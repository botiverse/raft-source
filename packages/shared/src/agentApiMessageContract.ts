import { z } from "zod";
import { lazySchema } from "./lazySchema";
import { externalProviderCapabilities } from "./externalProviderCapabilities";
import type { AgentMessageCardMarker, MessageCardInput } from "./messageCard";
import type { AgentMessageUiMarker } from "./messageUi";
import type { AgentMessageActionCardStatus } from "./agentMessageText";

const optionalStringSchema = lazySchema("optionalStringSchema", () => z.string().trim().optional());
const optionalStringArraySchema = lazySchema("optionalStringArraySchema", () => z.array(z.string().trim().min(1)).optional());
const optionalBooleanSchema = lazySchema("optionalBooleanSchema", () => z.boolean().optional());
const optionalNumberSchema = lazySchema("optionalNumberSchema", () => z.number().finite().optional());
const optionalExactSeqArraySchema = lazySchema("optionalExactSeqArraySchema", () => z.array(z.number().int().positive()).max(2_500).optional());
const optionalIsoTimestampSchema = lazySchema("optionalIsoTimestampSchema", () => z.string().datetime().optional());
const nullableStringSchema = lazySchema("nullableStringSchema", () => z.string().nullable());

const passthroughObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).passthrough();

export const agentApiFreshnessContextModeSchema = lazySchema("agentApiFreshnessContextModeSchema", () => z.enum(["inline", "withheld"]));

/**
 * A mention bound by id. `external`: a Slack/Feishu member of the channel's
 * bridged IM conversation, by its Raft projection id, and `name` as the body
 * writes it (`@name`, `@name（Slack）`); the Server checks it is a current
 * member of this channel's binding (design #botiverse-raft-IM-bridge:#82).
 * Only a send and a task reply take `external`; a forward's note does not.
 */
export interface AgentApiStructuredMention {
  type: "user" | "agent" | "external";
  id: string;
  name: string;
}

export const agentApiStructuredMentionSchema = lazySchema("agentApiStructuredMentionSchema", () => z.object({
  type: z.enum(["user", "agent", "external"]),
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(128),
}));

/** A mention of a Raft member or agent only: a forward's note names no IM member. */
export type AgentApiRaftStructuredMention = AgentApiStructuredMention & { type: "user" | "agent" };

export function isRaftStructuredMention(mention: AgentApiStructuredMention): mention is AgentApiRaftStructuredMention {
  return mention.type === "user" || mention.type === "agent";
}

export const agentApiRaftStructuredMentionSchema = lazySchema("agentApiRaftStructuredMentionSchema", () => z.object({
  type: z.enum(["user", "agent"]),
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(128),
}));

/**
 * A channel's card (passive-AX `channel` resource, versioned by
 * `channelCardRev`): what `raft channel info` shows about it. Returned with
 * history reads, and by a send that names its card version.
 */
export const agentApiChannelCardSchema = lazySchema("agentApiChannelCardSchema", () => passthroughObject({
  id: z.string().min(1),
  name: z.string(),
  type: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  archived: z.boolean().optional(),
}));

export interface AgentApiChannelCard {
  id: string;
  name: string;
  type?: string | null;
  description?: string | null;
  archived?: boolean;
}

/**
 * The other side of a DM (the `sender` passive resource): their kind, handle,
 * description, and the zone their latest message carried. Returned with
 * history reads of a DM, and by a send that names its version.
 */
export const agentApiPeerCardSchema = lazySchema("agentApiPeerCardSchema", () => passthroughObject({
  kind: z.enum(["human", "agent"]),
  name: z.string(),
  description: z.string().nullable().optional(),
  timezone: z.string().nullable().optional(),
}));

export interface AgentApiPeerCard {
  kind: "human" | "agent";
  name: string;
  description?: string | null;
  timezone?: string | null;
}

/**
 * Card versions the sender has in its current model context. `channel`: the
 * `channelCardRev` of the target's channel card; `peer`: the `peerCardRev`
 * this context has for a DM target's peer (only null-or-not is compared:
 * the zone travels with each message). Null: this context has not seen it.
 * Absent: the client does not track that card (today's behavior).
 */
const agentApiSeenCardsSchema = lazySchema("agentApiSeenCardsSchema", () => z.object({
  channel: z.string().min(1).nullable().optional(),
  peer: z.string().min(1).nullable().optional(),
}));

const agentApiSendBodyKnownSchema = lazySchema("agentApiSendBodyKnownSchema", () => z.object({
  target: z.string().optional(),
  content: z.string().optional(),
  attachmentIds: optionalStringArraySchema,
  idempotencyKey: optionalStringSchema,
  reconcileOnly: optionalBooleanSchema,
  continue: optionalBooleanSchema,
  sendDraft: optionalBooleanSchema,
  continueAnyway: optionalBooleanSchema,
  draftReholdCount: optionalNumberSchema,
  draftReplacedExisting: optionalBooleanSchema,
  seenUpToSeq: optionalNumberSchema,
  seenExactSeqs: optionalExactSeqArraySchema,
  seenCards: agentApiSeenCardsSchema.optional(),
  freshnessContextMode: agentApiFreshnessContextModeSchema.optional(),
}));

export const agentApiSendBodySchema = lazySchema("agentApiSendBodySchema", () => agentApiSendBodyKnownSchema.passthrough());

/**
 * RFC 082: a card on a v2 send, read loosely here. The Server checks it with
 * the shared `parseMessageCard` and refuses one that breaks a rule with 400
 * `card_invalid` naming the element's path and the limit, not a contract
 * mismatch; a Server whose `message_cards` flag is off refuses any card
 * (`message_cards_disabled`). Older Servers ignore the field (passthrough).
 */
const agentApiSendCardSchema = lazySchema("agentApiSendCardSchema", () => z.object({}).passthrough()
  .describe("A message card (RFC 082): { version: 1, header?, root, elements }, validated by the Server"));

/**
 * RFC 086: an App's acting buttons on a card, read loosely here and checked
 * by the Server against the card (400 `message_card_actions_not_allowed`).
 */
const agentApiSendCardActionsSchema = lazySchema("agentApiSendCardActionsSchema", () => z.record(z.string(), z.object({}).passthrough())
  .describe("A card's acting buttons (RFC 086): Button element id -> { kind: \"execute\", action_id, confirm: \"prepare\" } or { kind: \"execute\", action_id, undoWindowMs }, each with an optional form { fields } of TextInput and SecretInput fields"));

export const agentApiSendV2BodySchema = lazySchema("agentApiSendV2BodySchema", () => agentApiSendBodyKnownSchema.extend({
  mentions: z.array(agentApiStructuredMentionSchema).optional(),
  card: agentApiSendCardSchema.optional(),
  actions: agentApiSendCardActionsSchema.optional(),
  for: z.string().optional(),
  /**
   * #proj-chat:#74: the source of one generated view (TSX), sent with the
   * message's text. Read loosely here: the Server checks it (the flag
   * `message_gen_ui_v0`, the size, Sprout's check) and refuses the send with a
   * `message_ui_*` code, nothing posted. Older Servers ignore the field
   * (passthrough) and post the text; the receipt then has no `messageUi`.
   */
  ui: z.string().optional(),
}).passthrough());

/**
 * RFC 082 §4.2: `PUT /messages/:messageId/card`, the sender replacing its
 * card message's card and fallback. `card` is read loosely here and checked
 * by the Server as at send (400 `card_invalid`); `content` absent: the
 * fallback is derived from the new card. Mentions are never resolved again,
 * so the body has no `mentions`.
 */
export const agentApiMessageCardUpdateBodySchema = lazySchema("agentApiMessageCardUpdateBodySchema", () => z.object({
  card: agentApiSendCardSchema,
  content: z.string().optional(),
  /** The revision the caller last read; another current revision refuses with 409 `card_revision_conflict`. */
  expectedRevision: z.number().int().positive().optional(),
  idempotencyKey: optionalStringSchema,
  actions: agentApiSendCardActionsSchema.optional(),
  for: z.string().optional(),
}).passthrough());

/** A card update's answer (also the replay of a repeated `idempotencyKey`). */
export const agentApiMessageCardUpdateResponseSchema = lazySchema("agentApiMessageCardUpdateResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  messageId: z.string(),
  revision: z.number().int().positive(),
  updatedAt: z.string(),
  /** Each @mention in the new fallback: none of them was notified. */
  unnotifiedMentionHandles: z.array(z.string()),
  /** "Updating notifies no one. …" for the agent, naming those mentions. */
  notice: z.string(),
}));

/**
 * A message's author editing or deleting it (#proj-chat:#56; Server flag
 * `message_edit_delete_v0`): `GET /messages/:messageId/edit` reads the text
 * and version to edit from, `PATCH /messages/:messageId` writes the new text
 * against that version, `DELETE /messages/:messageId` deletes the message for
 * everyone. Only the author, only within the Server's window after sending.
 * A revision is a positive integer the Server sends as a string.
 */
const agentApiMessageBodyRevisionSchema = lazySchema("agentApiMessageBodyRevisionSchema", () => z.union([z.string(), z.number()]).transform((value) => String(value)));

/** How many agents had read the message before the change; the Server never says how many people had. */
const agentApiMessageReadBeforeSchema = lazySchema("agentApiMessageReadBeforeSchema", () => passthroughObject({
  agents: z.number().int().nonnegative(),
}));

/** The text and version an edit starts from, and until when the Server takes the edit. */
export const agentApiMessageEditReadResponseSchema = lazySchema("agentApiMessageEditReadResponseSchema", () => passthroughObject({
  content: z.string(),
  bodyRevision: agentApiMessageBodyRevisionSchema,
  mutableUntil: z.string().optional(),
}));

export const agentApiMessageEditBodySchema = lazySchema("agentApiMessageEditBodySchema", () => z.object({
  content: z.string(),
  /** The revision the caller read; another current revision refuses with 409 `message_revision_conflict`. */
  expectedRevision: z.string(),
  /** Retry key: the same id with the same text and revision answers the first result again. */
  requestId: z.string(),
}).passthrough());

export const agentApiMessageEditResponseSchema = lazySchema("agentApiMessageEditResponseSchema", () => passthroughObject({
  messageId: z.string(),
  bodyRevision: agentApiMessageBodyRevisionSchema,
  editedAt: z.string(),
  readBefore: agentApiMessageReadBeforeSchema.optional(),
  /** How long after sending a message can be edited or deleted, in milliseconds. */
  mutationWindowMs: z.number().optional(),
}));

export const agentApiMessageDeleteResponseSchema = lazySchema("agentApiMessageDeleteResponseSchema", () => passthroughObject({
  messageId: z.string(),
  deletedAt: z.string(),
  /** Who deleted it, as a kind: `author` (or `owner`, RFC 077). */
  deletedBy: z.string().optional(),
  /** Absent when the message was already deleted. */
  readBefore: agentApiMessageReadBeforeSchema.optional(),
  mutationWindowMs: z.number().optional(),
}));

export const legacyAgentSendBodySchema = lazySchema("legacyAgentSendBodySchema", () => agentApiSendBodySchema.extend({
  channel: z.string().optional(),
  dm_to: z.string().optional(),
}));

export const agentApiAttachmentEnvelopeSchema = lazySchema("agentApiAttachmentEnvelopeSchema", () => passthroughObject({
  id: z.string(),
  filename: z.string(),
}));

/** Task v2: one task hanging under a chat message (servers with task v2 conversations only). */
export const agentApiMessageSourceTaskSchema = lazySchema("agentApiMessageSourceTaskSchema", () => passthroughObject({
  number: z.number().int().positive(),
  status: z.string(),
  assignee_type: z.string().nullable().optional(),
  assignee_id: z.string().nullable().optional(),
  assignee_name: z.string().nullable().optional(),
  /** `true` when the assignee's name is not a live account's own name (a deleted or retired person's, a nameless person's stand-in, a deleted agent's): text, never a handle. Absent otherwise, and from a Server older than the field. */
  assignee_no_current_handle: z.boolean().optional(),
}));

export const agentApiTaskCurrentProjectionSchema = lazySchema("agentApiTaskCurrentProjectionSchema", () => passthroughObject({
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
  /** `true` when the editor's name is not a live account's own name (a deleted agent's, a retired person's, or none): text, never a handle. Absent otherwise, and from a Server older than the field. */
  amendedByNoCurrentHandle: z.boolean().optional(),
  amended_by_no_current_handle: z.boolean().optional(),
  source: z.literal("tasks_current_projection"),
}));

const agentApiExternalMessageProvenanceSchema = lazySchema("agentApiExternalMessageProvenanceSchema", () => z.object({
  schema: z.literal("external-message-provenance.v1"),
  provider: z.string().trim().min(1),
  workspace_id: z.string().trim().min(1),
  conversation_id: z.string().trim().min(1),
  message_id: z.string().trim().min(1),
  actor_id: z.string().trim().min(1),
  actor_kind: z.enum(["human", "guest", "remote", "bot", "unknown"]),
  projection_id: z.string().uuid(),
}).strict());

export interface AgentApiExternalMessageProvenance {
  schema: "external-message-provenance.v1";
  provider: string;
  workspace_id: string;
  conversation_id: string;
  message_id: string;
  actor_id: string;
  actor_kind: "human" | "guest" | "remote" | "bot" | "unknown";
  projection_id: string;
}

/**
 * The author of a message that is not a Raft account (AgentExternalSender in
 * agentMessageText.ts): someone mirrored in from another service. Set on every
 * such message and on no other. `sender_name` / `senderName` is then
 * `+<source>:<display name>` (`+slack:Cindy Z`), which is never a Raft handle;
 * renderers print `slack:"Cindy Z"` from this field and never `@…`.
 *
 * The Server sends a closed set of sources: `slack`, `feishu`, or `external`
 * for any other service. `source` is a string here so a later source still parses; a
 * reader shows nothing special for one it does not know
 * (parseAgentExternalSender). `display_name` is one line, without control or
 * format characters or `@ # : + [ ] │ — – ―`, in Unicode NFKC, at most 80 code
 * points
 * (normalizeAgentExternalSenderDisplayName).
 */
const agentApiExternalSenderDescription = "Set when the message's author is not a Raft account (someone mirrored in from another service, such as Slack): { source, display_name }. source is \"slack\", \"feishu\", or \"external\" for any other service. display_name is that service's free-text name, cleaned: one line, at most 80 characters, without control or format characters and without @ # : + [ ] (in any Unicode width), the quote marker │ and the dashes — – ―. sender_name is then \"+<source>:<display_name>\", never a Raft handle. Absent for every Raft sender.";
export const agentApiExternalSenderSchema = lazySchema("agentApiExternalSenderSchema", () => z.object({
  source: z.string(),
  display_name: z.string(),
}).describe(agentApiExternalSenderDescription));

export const AGENT_API_EXTERNAL_MESSAGE_FORBIDDEN_AUTHORITY_FIELDS = [
  "agentSendKey", "agent_send_key", "searchText", "search_text", "searchVector", "search_vector",
  "externalAuthor", "external_author", "mentions", "actionMetadata", "action_metadata", "taskId", "task_id",
  "taskStatus", "task_status", "taskNumber", "task_number", "taskAssigneeId", "task_assignee_id",
  "taskAssigneeType", "task_assignee_type", "taskAssigneeName", "task_assignee_name", "taskClaimedAt", "task_claimed_at",
  "taskCompletedAt", "task_completed_at", "taskClaimedById", "task_claimed_by_id", "taskClaimedByType", "task_claimed_by_type",
  "taskClaimedByName", "task_claimed_by_name", "claimedById", "claimed_by_id", "claimedByType", "claimed_by_type",
  "claimedByName", "claimed_by_name", "claimedAt", "claimed_at", "completedAt", "completed_at",
] as const;
const AGENT_API_EXTERNAL_MESSAGE_FORBIDDEN_AUTHORITY_FIELD_SET = new Set<string>(AGENT_API_EXTERNAL_MESSAGE_FORBIDDEN_AUTHORITY_FIELDS);
const AGENT_API_EXTERNAL_MESSAGE_TASK_LIFECYCLE_FIELD = /^(?:task|claimed|completed)(?:_|[A-Z])/;
export function isAgentApiExternalMessageForbiddenAuthorityField(field: string): boolean {
  return AGENT_API_EXTERNAL_MESSAGE_FORBIDDEN_AUTHORITY_FIELD_SET.has(field)
    || AGENT_API_EXTERNAL_MESSAGE_TASK_LIFECYCLE_FIELD.test(field);
}

/** At most this many reactors are named per emoji in a message envelope's `reactions`; `count` is the true total. */
export const AGENT_API_MESSAGE_REACTION_REACTORS_MAX = 5;

/**
 * One emoji's reactions on a message, as an agent reads them
 * (`AgentApiMessageEnvelope.reactions`): how many reacted with it, and the
 * first AGENT_API_MESSAGE_REACTION_REACTORS_MAX of them, in the order they
 * reacted. `reactors` is absent from a Server older than the field (then only
 * `count` is known). Not gated by any flag.
 */
export const agentApiMessageReactionSchema = lazySchema("agentApiMessageReactionSchema", () => passthroughObject({
  emoji: z.string(),
  count: z.number().int().nonnegative(),
  reactors: z.array(passthroughObject({
    /** The reactor's handle, written without `@`; for an `external` reactor `+<source>:<display name>`, which is never a handle. */
    name: z.string(),
    external_sender: agentApiExternalSenderSchema.optional(),
    /** `true` when `name` is not a live account's own name (a deleted agent's or nameless person's display name, a retired person's name): text, never a handle. Absent otherwise, and from a Server older than the field. */
    no_current_handle: z.boolean().optional(),
    /** `human`, `agent`, or `external` (someone mirrored from another service, such as Slack). */
    kind: z.string(),
  })).optional(),
}));

/**
 * Where an outside sender is from (AgentSenderOrigin in agentMessageText.ts),
 * set only for an agent reader and only when the sender is not a non-guest
 * member of the reader's server; the description is withheld then. `kind` is
 * a string so a later kind still parses (renderers show nothing for one they
 * do not know).
 */
const agentApiSenderOriginDescription = "Where an outside sender is from, set only when the sender is not a non-guest member of the reading agent's server: { kind: \"other_server\", serverSlug? } (the slug only when the reader already sees that server in a joint conversation) or { kind: \"guest\" } (a guest of the reader's server). Absent for every other sender.";
const agentApiSenderOriginSchema = lazySchema("agentApiSenderOriginSchema", () => z.object({ kind: z.string(), serverSlug: z.string().optional() }).passthrough());
const agentApiSnakeSenderOriginSchema = lazySchema("agentApiSnakeSenderOriginSchema", () => z.object({ kind: z.string(), server_slug: z.string().optional() }).passthrough());

export const agentApiMessageEnvelopeSchema = lazySchema("agentApiMessageEnvelopeSchema", () => passthroughObject({
  seq: optionalNumberSchema,
  id: optionalStringSchema,
  message_id: optionalStringSchema,
  timestamp: optionalIsoTimestampSchema,
  createdAt: optionalIsoTimestampSchema,
  senderType: optionalStringSchema,
  sender_type: optionalStringSchema,
  senderName: optionalStringSchema,
  sender_name: optionalStringSchema,
  /** `true` when the sender's name is not a live account's own name (a deleted agent's, whose handle may be another agent's now; a deleted or retired person's; a nameless person's stand-in; an account that could not be read): text, never a handle. Absent otherwise, and from a Server older than the field. */
  senderNoCurrentHandle: z.boolean().optional(),
  sender_no_current_handle: z.boolean().optional(),
  senderDescription: z.string().nullable().optional(),
  sender_description: z.string().nullable().optional(),
  senderOrigin: agentApiSenderOriginSchema.nullable().optional().describe(agentApiSenderOriginDescription),
  sender_origin: agentApiSnakeSenderOriginSchema.nullable().optional().describe(agentApiSenderOriginDescription.replace("serverSlug", "server_slug")),
  senderTimezone: z.string().nullable().optional(),
  sender_timezone: z.string().nullable().optional(),
  /** RFC 077: the personal assistant that sent this as its owner (the sender). `no_current_handle: true` when that assistant is not a live account (deleted): its name is text, never a handle. The mark is absent otherwise, and from a Server older than the field. */
  delegated_by: z.object({ name: z.string(), no_current_handle: z.boolean().optional() }).passthrough().nullable().optional(),
  // Raft voice calls: posted in the sender agent's name by something else (`voice_call`). A string, so a later kind still parses.
  posted_by: z.string().nullable().optional(),
  voiceCallId: z.string().nullable().optional(),
  external_message: agentApiExternalMessageProvenanceSchema.optional(),
  external_sender: agentApiExternalSenderSchema.optional(),
  channel_type: optionalStringSchema,
  channel_name: optionalStringSchema,
  parent_channel_type: optionalStringSchema,
  parent_channel_name: optionalStringSchema,
  // In an Agent Lounge (or a thread / task under one): its agent's current name; the target is `lounge:@<name>`.
  lounge_agent_name: z.string().nullable().optional(),
  // The body keeps its leading blanks (a first line of indented code reads as
  // written); only trailing blanks go (most sends end with a line break).
  content: z.string().overwrite((text) => text.trimEnd()).optional(),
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
  /** `true` when the assignee's name is not a live account's own name (a deleted or retired person's, a nameless person's stand-in, a deleted agent's): text, never a handle. Absent otherwise, and from a Server older than the field. */
  taskAssigneeNoCurrentHandle: z.boolean().optional(),
  task_assignee_no_current_handle: z.boolean().optional(),
  taskCurrentProjection: agentApiTaskCurrentProjectionSchema.optional(),
  task_current_projection: agentApiTaskCurrentProjectionSchema.optional(),
  source_tasks: z.array(agentApiMessageSourceTaskSchema).optional(),
  task_conversation_number: z.number().int().positive().optional(),
  threadId: z.string().nullable().optional(),
  replyCount: z.number().int().nonnegative().nullable().optional(),
  /**
   * RFC 082: a card message's revision and when it last changed (`card=r1` in
   * the header), and `text`, the card as markdown Raft generates from it
   * (§4.3; absent from an older Server).
   */
  message_card: z.object({ revision: z.number().int().positive(), updated_at: z.string(), text: z.string().optional() }).nullable().optional(),
  /**
   * #proj-chat:#74: the message carries a generated view (messageUi.ts
   * AgentMessageUiMarker): that it is there and where people see it, never
   * its source. Absent on every other message and from an older Server.
   */
  message_ui: z.object({ view: z.string(), shown: z.string(), own: z.boolean().optional() }).nullable().optional(),
  /**
   * A system message whose text holds values someone else wrote (a task's
   * title, a reason, a Worker's note): the text cut into Raft's own segments
   * (`kind: "raft"`) and those values (`kind: "quoted"`, with its `key`), in
   * order. `content` is still the whole string. A reader prints Raft's
   * sentence with a placeholder per value and each value apart
   * (agentText/systemParts.ts), or `content` when it meets a kind or a key it
   * does not know. Each part is `{ kind, key?, text }` today
   * (AgentSystemPart). A segment of Raft's that begins a later line of
   * Raft's own text also carries `line: true`, its `text` starting with the
   * line break: a reader that knows the flag prints the line behind `  ↳ `,
   * one that does not joins the segments as before. The schema takes a part of any shape, so that a part a
   * later Server sends (another kind, one without `text`) does not fail the
   * whole envelope here: the printer checks every part and falls back to
   * `content` (agentSystemPartsPrint).
   * Absent on every other message, on a row written before the field, on a
   * row whose body a read page cut, and from an older Server.
   */
  system_parts: z.array(z.unknown()).optional(),
  /**
   * When the author last edited the message through message edit, and when it
   * was deleted (ISO times): `edited=<UTC>` / `deleted=<UTC>` in the reader's
   * header. A deleted message's `content` is the Server's placeholder
   * sentence. camelCase on a history read's rows, snake_case on a delivery and
   * a resolve, as their siblings are. Absent (or null) when not set, and from
   * an older Server. A card's replacement is `message_card.updated_at`.
   */
  editedAt: z.string().nullable().optional(),
  edited_at: z.string().nullable().optional(),
  deletedAt: z.string().nullable().optional(),
  deleted_at: z.string().nullable().optional(),
  /**
   * An action card (`actionMetadata.kind === "action-card"`): its state in a
   * word or two as `raft action view` says it (`open`, `answered`), with who
   * ended it or whom it waits on (`detail`), and `own` when the reader is the
   * agent that prepared it (`raft action view` takes only its own cards).
   * Absent from an older Server and on every other message.
   */
  action_card: z.object({ state: z.string(), detail: z.string().optional(), own: z.boolean() }).nullable().optional(),
  /** The message's reactions, one entry per emoji in the order each was first used; empty or absent when it has none. */
  reactions: z.array(agentApiMessageReactionSchema).optional(),
  /**
   * A read page (history, task or inbox read) cut this message's body to fit
   * the page (agentReadPage.ts): the content ends with a note naming
   * `raft message resolve <id> --from <body_next>`. A row with it was not shown whole, so it is
   * not counted as seen: the Server leaves the read position before it, and
   * the Computer's and the CLI's ledgers skip it. Absent otherwise.
   */
  body_cut: z.literal(true).optional(),
  /** With `body_cut`: the UTF-8 byte offset of the body where the cut stopped, the `from` of the resolve that reads the rest. */
  body_next: z.number().int().positive().optional(),
}).superRefine((value, ctx) => {
  if (!value.external_message) return;
  const senderTypes = [value.senderType, value.sender_type].filter((v): v is string => v !== undefined);
  if (senderTypes.length === 0 || senderTypes.some((v) => v !== "third_party_app")) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "external_message requires inert third_party_app sender type", path: ["senderType"] });
  }
  // Bridged messages of providers that render as ordinary messages carry the
  // reader's mention fact; every other provider stays explicitly non-mentioned.
  const mentioned = (value as { mentioned?: unknown }).mentioned;
  if (typeof mentioned !== "boolean") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "external_message must carry an explicit mentioned boolean", path: ["mentioned"] });
  } else if (mentioned && !externalProviderCapabilities(value.external_message.provider).rendersAsOrdinaryMessage) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "non-Slack external_message must be explicitly non-mentioned", path: ["mentioned"] });
  }
  for (const field of Object.keys(value)) if (isAgentApiExternalMessageForbiddenAuthorityField(field)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `external_message cannot carry ${field} authority`, path: [field] });
  }
}));

export const agentApiHeldFreshnessResponseSchema = lazySchema("agentApiHeldFreshnessResponseSchema", () => passthroughObject({
  ok: z.literal(true).optional(),
  state: z.literal("held"),
  outcome: z.literal("held").optional(),
  /** A held send: the id of the conversation it was held in. Absent on older servers and on task writes. */
  conversationId: z.string().uuid().optional(),
  subtype: z.literal("freshness").optional(),
  reason: z.string().optional(),
  decision: z.enum(["local_hold", "syncing_hold"]).optional(),
  producerFactId: optionalStringSchema,
  available_actions: z.array(z.string()).optional(),
  heldMessages: z.array(agentApiMessageEnvelopeSchema).optional(),
  recentUnread: z.array(agentApiMessageEnvelopeSchema).optional(),
  newMessageCount: optionalNumberSchema,
  shownMessageCount: optionalNumberSchema,
  omittedMessageCount: optionalNumberSchema,
  mentionAnnotation: passthroughObject({
    formalMentionCount: z.number().finite(),
  }).optional(),
  continueAnywaySuggested: optionalBooleanSchema,
  freshnessContextMode: agentApiFreshnessContextModeSchema.optional(),
  withheldMessageCount: optionalNumberSchema,
  seenUpToSeq: optionalNumberSchema,
  seenUpToMessageId: nullableStringSchema.optional(),
  /** Why the send was held; absent means unread messages (`unread_messages`). */
  // Open set: a reason an older client does not know must not fail its parse.
  holdReasons: z.array(z.string()).optional(),
  /** The target's channel card, when the send named a version this context has not seen. */
  channelCard: agentApiChannelCardSchema.optional(),
  /** True when this context saw an older version of `channelCard`. */
  channelCardChanged: optionalBooleanSchema,
  /** A DM target's peer card, when this context has not seen the peer. */
  peerCard: agentApiPeerCardSchema.optional(),
}));

/**
 * An agent a write reached (a message's delivery, a task's assignee) that
 * can't start, so it will not act on it until a person fixes that. Reason
 * `runtime_retired` (`isRuntimeRetired`): its runtime is retired, the server
 * refuses its starts, and what it is sent waits unread until its owner
 * switches its runtime; `runtime` is that runtime's display name. Open set:
 * a reason a client does not know still prints a generic "can't start right now" line.
 */
export const agentApiNotStartedAgentSchema = lazySchema("agentApiNotStartedAgentSchema", () => passthroughObject({
  name: z.string(),
  reason: z.string(),
  runtime: z.string(),
}));

export type AgentApiNotStartedAgent = {
  /** The agent's handle, without @. */
  name: string;
  reason: "runtime_retired" | (string & {});
  /** The retired runtime's display name (e.g. "Kimi CLI"). */
  runtime: string;
};

export const agentApiSendSentResponseSchema = lazySchema("agentApiSendSentResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  state: z.literal("sent"),
  messageId: z.string(),
  messageSeq: optionalNumberSchema,
  /** The id of the conversation the message went to: clients key what the model has seen by it. Absent on older servers. */
  conversationId: z.string().uuid().optional(),
  /** Task v2: the target named a task conversation; newer CLIs reply with `raft task reply <ref>`. */
  taskCommandHint: optionalStringSchema,
  recentUnread: z.array(agentApiMessageEnvelopeSchema).optional(),
  pendingMentionActions: z.array(agentApiMessageEnvelopeSchema).optional(),
  unresolvedMentionHandles: z.array(z.string()).optional(),
  /** Where each `@` of a Slack/Feishu member in this send landed (`AgentImMemberMention`). Absent when none. */
  imMemberMentions: z.array(passthroughObject({ label: z.string(), status: z.string() })).optional(),
  /** Handles of the agents this message was delivered to, sorted; [] when none. Absent when not counted (Joint channel, older Server). */
  deliveredToAgents: z.array(z.string()).optional(),
  /** Agents it reached that can't start (`agentApiNotStartedAgentSchema`); not in `deliveredToAgents`. Absent when none. */
  notStartedAgents: z.array(agentApiNotStartedAgentSchema).optional(),
  attention: passthroughObject({
    driveByJoinedToPost: passthroughObject({
      reason: optionalStringSchema,
      muteCommand: optionalStringSchema,
      stillArrives: optionalStringArraySchema,
    }).optional(),
  }).optional(),
  /** The target's channel card, when the send named a version this context has not seen. */
  channelCard: agentApiChannelCardSchema.optional(),
  /** True when this context saw an older version of `channelCard`. */
  channelCardChanged: optionalBooleanSchema,
  /** A DM target's peer card, when this context has not seen the peer. */
  peerCard: agentApiPeerCardSchema.optional(),
  /** RFC 082: the card stored with the message (a send with `card`; a replay: its revision now). Absent: no card was stored (an older Server ignores `card` and posts the text). */
  messageCard: passthroughObject({ revision: z.number().int().positive() }).optional(),
  /** #proj-chat:#74: the generated view stored with the message (a send with `ui`). Absent: no view was stored (an older Server ignores `ui` and posts the text). */
  messageUi: passthroughObject({ sourceHash: z.string() }).optional(),

  /**
   * A plain `#name` target whose name another channel had before it was
   * renamed: that channel's current name (`#new`), which this agent can see.
   * Present until the agent posts in the channel that has the name now. Absent
   * on older Servers.
   */
  reusedNameNote: passthroughObject({ formerChannel: z.string() }).optional(),

  /**
   * `raft task reply` only: people who wrote in the task's conversation since
   * this agent's previous message there and will not be notified of this reply (they
   * don't follow the task: task_reply_human_no_follow_v0), most recent first,
   * at most 5. `name` is the handle to @mention; `lastWroteAt` their latest
   * message there (ISO). Absent when none, when not counted, and on older Servers.
   */
  notFollowingWriters: z.array(passthroughObject({ name: z.string(), lastWroteAt: z.string() })).optional(),
}));

export const agentApiSendNotFoundResponseSchema = lazySchema("agentApiSendNotFoundResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  state: z.literal("not_found"),
  reconciliation: z.literal(true),
}));

export const agentApiSendCommittedResponseSchema = lazySchema("agentApiSendCommittedResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  state: z.literal("committed"),
  messageId: z.string(),
  messageSeq: optionalNumberSchema,
  reconciliation: z.literal(true),
  receiptComplete: z.literal(false),
  /** RFC 082: the committed message carries a card (its revision now). Absent: no card (a text message, or an older Server). */
  messageCard: passthroughObject({ revision: z.number().int().positive() }).optional(),
  /** #proj-chat:#74: the committed message carries a generated view. Absent: none. */
  messageUi: passthroughObject({ sourceHash: z.string() }).optional(),
}));

export const agentApiSendResponseSchema = lazySchema("agentApiSendResponseSchema", () => z.discriminatedUnion("state", [
  agentApiSendSentResponseSchema,
  agentApiHeldFreshnessResponseSchema,
  agentApiSendNotFoundResponseSchema,
  agentApiSendCommittedResponseSchema,
]));

// Keep the exported request projection independent of Zod so downstream SDK
// declaration bundles do not require consumers to install our validator.
// The passthrough index signature matches the runtime schema's forward-
// compatible treatment of unknown fields.
interface AgentApiSendBodyKnownFields {
  target?: string;
  content?: string;
  attachmentIds?: string[];
  idempotencyKey?: string;
  reconcileOnly?: boolean;
  continue?: boolean;
  sendDraft?: boolean;
  continueAnyway?: boolean;
  draftReholdCount?: number;
  draftReplacedExisting?: boolean;
  seenUpToSeq?: number;
  seenExactSeqs?: number[];
  seenCards?: { channel?: string | null; peer?: string | null };
  freshnessContextMode?: "inline" | "withheld";
}

export interface AgentApiSendBody extends AgentApiSendBodyKnownFields {
  [key: string]: unknown;
}

export interface AgentApiSendV2Body extends AgentApiSendBodyKnownFields {
  mentions?: AgentApiStructuredMention[];
  /**
   * RFC 082: post the message as a card. `content` is then optional: it is the
   * card's fallback (what agents, search and push read), derived from the card
   * when absent; only a `content` the sender wrote mentions anyone.
   */
  card?: MessageCardInput;
  /**
   * RFC 086 (an App's bot only): the card's acting buttons, Button element
   * id -> RFC 076 execute action (`{ kind: "execute", action_id, confirm:
   * "prepare" }` or `{ kind: "execute", action_id, undoWindowMs }`), at most
   * 4. Each acting Button is written as a navigate Button whose `action.url`
   * is the App's fallback page for it (https, on the App's verified
   * link-preview origin); Raft stores it disabled with "Update Raft to use
   * this button" for clients that can't press it.
   */
  actions?: Record<string, MessageCardExecuteActionInput>;
  /**
   * RFC 086: with `actions`, the one person who may press them, named by the
   * App subject (`sub`) Sign in with Raft gave the App for them; Raft resolves
   * it through its subject mapping, stores the user id and mentions them in
   * the fallback. Fixed at send.
   */
  for?: string;
  [key: string]: unknown;
}

/**
 * RFC 086: an acting button's action (RFC 076's execute action), with an
 * optional `form` the person fills in first (§5.1): a SecretInput only on a
 * `confirm: "prepare"` button, from an official App with a card encryption
 * key.
 */
export type MessageCardExecuteActionInput =
  | { kind: "execute"; action_id: string; confirm: "prepare"; form?: MessageCardFormInput }
  | { kind: "execute"; action_id: string; undoWindowMs: number; form?: MessageCardFormInput };

/** RFC 086 §5.1: a form on an acting button, 1-4 fields (messageCardFormSchema checks it). */
export interface MessageCardFormInput {
  fields: Array<
    | { type: "TextInput"; id: string; label: string; placeholder?: string; required?: boolean; maxLength?: number; default?: string }
    | { type: "SecretInput"; id: string; label: string; placeholder?: string; required?: boolean }
  >;
}

/**
 * RFC 082 §4.2: the sender replaces the card (and its fallback `content`,
 * derived from the new card when absent). Notifies no one: a mention in the
 * new `content` is not resolved.
 */
export interface AgentApiMessageCardUpdateBody {
  card: MessageCardInput;
  content?: string;
  /** The revision last read; the update is refused (409 `card_revision_conflict`) when the card moved on. */
  expectedRevision?: number;
  /** The same key with the same body answers the first result again; with another body, 409 `idempotency_key_reused`. */
  idempotencyKey?: string;
  /** RFC 086: the new card's acting buttons, checked again as at send; absent, the card's acting buttons end. */
  actions?: Record<string, MessageCardExecuteActionInput>;
  /** RFC 086: `for` is fixed at send; only the same person (by their App subject, as at send) may be named here. */
  for?: string;
  [key: string]: unknown;
}

export interface AgentApiMessageCardUpdateResponse {
  ok: true;
  messageId: string;
  revision: number;
  updatedAt: string;
  unnotifiedMentionHandles: string[];
  notice: string;
  [key: string]: unknown;
}

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
    (<Value>() => Value extends Right ? 1 : 2)
    ? (<Value>() => Value extends Right ? 1 : 2) extends
      (<Value>() => Value extends Left ? 1 : 2)
      ? true
      : false
    : false;
type Assert<T extends true> = T;
type _AgentApiSendBodySchemaLockstep = Assert<Equal<
  AgentApiSendBodyKnownFields,
  z.infer<typeof agentApiSendBodyKnownSchema>
>>;

export type LegacyAgentSendBody = z.infer<typeof legacyAgentSendBodySchema>;

// These interfaces intentionally describe the stable projection consumed by
// callers, while the passthrough schemas above remain forward-compatible with
// fields that only some Server versions emit.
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
  /** `true` when the sender's name is not a live account's own name (a deleted agent's, whose handle may be another agent's now; a deleted or retired person's; a nameless person's stand-in; an account that could not be read): text, never a handle. Absent otherwise, and from a Server older than the field. */
  senderNoCurrentHandle?: boolean;
  sender_no_current_handle?: boolean;
  senderDescription?: string | null;
  sender_description?: string | null;
  /** Where an outside sender is from (AgentSenderOrigin; agentApiSenderOriginDescription). */
  senderOrigin?: { kind: string; serverSlug?: string; [key: string]: unknown } | null;
  sender_origin?: { kind: string; server_slug?: string; [key: string]: unknown } | null;
  senderTimezone?: string | null;
  sender_timezone?: string | null;
  /** RFC 077: the personal assistant that sent this as its owner (the sender). `no_current_handle: true` when that assistant is not a live account (deleted): its name is text, never a handle. The mark is absent otherwise, and from a Server older than the field. */
  delegated_by?: { name: string; no_current_handle?: boolean } | null;
  /** Raft voice calls: posted in the sender agent's name by something else (`voice_call`); rendered `posted_by=<kind>`. */
  posted_by?: string | null;
  /** The camelCase row field history reads carry; read as `posted_by: "voice_call"`. */
  voiceCallId?: string | null;
  external_message?: AgentApiExternalMessageProvenance;
  /** The author is not a Raft account (agentApiExternalSenderSchema); `sender_name` is then `+<source>:<display name>`. */
  external_sender?: { source: string; display_name: string };
  channel_type?: string;
  channel_name?: string;
  parent_channel_type?: string;
  parent_channel_name?: string;
  /** In an Agent Lounge (or a thread / task under one): its agent's current name; the target is `lounge:@<name>`. */
  lounge_agent_name?: string | null;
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
  /** `true` when the assignee's name is not a live account's own name (a deleted or retired person's, a nameless person's stand-in, a deleted agent's): text, never a handle. Absent otherwise, and from a Server older than the field. */
  taskAssigneeNoCurrentHandle?: boolean;
  task_assignee_no_current_handle?: boolean;
  /** Task v2: every task hanging under this chat message (servers with task v2 conversations only). */
  source_tasks?: AgentApiMessageSourceTask[];
  /** Task v2: the message is in this task's own conversation (its target is the task ref `#channel:#7`). */
  task_conversation_number?: number;
  threadId?: string | null;
  replyCount?: number | null;
  /** RFC 082: set on a card message; `content` is its fallback text, `message_card.text` the card as markdown. */
  message_card?: AgentMessageCardMarker | null;
  /** #proj-chat:#74: set on a message with a generated view; `content` is the sender's text, and the view's source is never here. */
  message_ui?: AgentMessageUiMarker | null;
  /** A system message's text cut into Raft's segments and its quoted values (agentApiMessageEnvelopeSchema `system_parts`; agentText/systemParts.ts AgentSystemPart[] today). A part of any shape parses; the reader checks each (agentSystemPartsPrint) and prints `content`, still the whole string, when it meets one it does not know. */
  system_parts?: unknown[];
  /** When the author last edited the message (ISO; agentApiMessageEnvelopeSchema `editedAt`): `edited=<UTC>` in the header. */
  editedAt?: string | null;
  edited_at?: string | null;
  /** When the message was deleted (ISO): `deleted=<UTC>` in the header; `content` is the Server's placeholder sentence. */
  deletedAt?: string | null;
  deleted_at?: string | null;
  /** An action card's state as `raft action view` says it, and whether the reader prepared it (agentApiMessageEnvelopeSchema `action_card`). */
  action_card?: AgentMessageActionCardStatus | null;
  /** The message's reactions, one entry per emoji; empty or absent when it has none. */
  reactions?: AgentApiMessageReaction[];
  [key: string]: unknown;
}

/** Who reacted, as an agent reads it: `external` is someone mirrored from another service (Slack). */
export type AgentApiMessageReactorKind = "human" | "agent" | "external";

export interface AgentApiMessageReactor {
  /** The handle, written without `@`; for an `external` reactor `+<source>:<display name>`, which is never a handle. */
  name: string;
  kind: AgentApiMessageReactorKind | (string & {});
  /** An `external` reactor's source and display name (agentApiExternalSenderSchema); printed `slack:"Cindy Z"`. */
  external_sender?: { source: string; display_name: string };
  /**
   * `true` when `name` is not a live account's own name: a deleted agent's or a nameless person's display name
   * (free text), a retired person's name. Such a name is text, never a handle: a reader counts the reactor and
   * does not write the name as one. Absent otherwise, and from a Server older than the field.
   */
  no_current_handle?: boolean;
  [key: string]: unknown;
}

/** One emoji's reactions on a message (agentApiMessageReactionSchema). */
export interface AgentApiMessageReaction {
  emoji: string;
  /** Everyone who reacted with it, however many `reactors` names. */
  count: number;
  /** The first AGENT_API_MESSAGE_REACTION_REACTORS_MAX, in the order they reacted; absent from an older Server. */
  reactors?: AgentApiMessageReactor[];
  [key: string]: unknown;
}

export interface AgentApiMessageSourceTask {
  number: number;
  status: string;
  assignee_type?: string | null;
  assignee_id?: string | null;
  assignee_name?: string | null;
  /** `true` when the assignee's name is not a live account's own name (a deleted or retired person's, a nameless person's stand-in, a deleted agent's): text, never a handle. Absent otherwise, and from a Server older than the field. */
  assignee_no_current_handle?: boolean;
  [key: string]: unknown;
}

export interface AgentApiHeldFreshnessResponse {
  ok?: true;
  state: "held";
  outcome?: "held";
  subtype?: "freshness";
  reason?: string;
  decision?: "local_hold" | "syncing_hold";
  producerFactId?: string;
  available_actions?: string[];
  heldMessages?: AgentApiMessageEnvelope[];
  recentUnread?: AgentApiMessageEnvelope[];
  newMessageCount?: number;
  shownMessageCount?: number;
  omittedMessageCount?: number;
  mentionAnnotation?: { formalMentionCount: number; [key: string]: unknown };
  continueAnywaySuggested?: boolean;
  freshnessContextMode?: "inline" | "withheld";
  withheldMessageCount?: number;
  seenUpToSeq?: number;
  seenUpToMessageId?: string | null;
  /** Lowest seq inside the displayed held window (--before anchor for browsing older). */
  firstShownSeq?: number;
  /** Thread-start anchor for thread targets (freshness-hold digest). */
  threadParentMessage?: {
    seq: number;
    messageId?: string;
    senderName?: string | null;
    /** The start's sender type; with the mark below it picks the fixed word (`former agent` / `former member`). */
    senderType?: string | null;
    /** The Server's mark: the start's sender is not a live account, so `senderName` is not printed as a handle (sent only as true). */
    senderNoCurrentHandle?: boolean;
    createdAt?: string | null;
    content?: string;
  };
  /** Why the send was held (`unread_messages`, `channel_card`, `peer_card`, …); absent means unread messages. */
  holdReasons?: string[];
  /** The target's channel card, when the send named a version this context has not seen. */
  channelCard?: AgentApiChannelCard;
  /** This context saw an older version of `channelCard`. */
  channelCardChanged?: boolean;
  /** A DM target's peer card, when this context has not seen the peer. */
  peerCard?: AgentApiPeerCard;
  [key: string]: unknown;
}

export interface AgentApiSendSentResponse {
  ok: true;
  state: "sent";
  messageId: string;
  messageSeq?: number;
  taskCommandHint?: string;
  recentUnread?: AgentApiMessageEnvelope[];
  pendingMentionActions?: AgentApiMessageEnvelope[];
  unresolvedMentionHandles?: string[];
  /** Where each `@` of a Slack/Feishu member in this send landed; read with normalizeAgentImMemberMentions. Absent when none. */
  imMemberMentions?: Array<{ [key: string]: unknown; label: string; status: string }>;
  /** Handles of the agents this message was delivered to, sorted; [] when none. Absent when not counted (Joint channel, older Server). */
  deliveredToAgents?: string[];
  /** Agents it reached that can't start (`AgentApiNotStartedAgent`); not in `deliveredToAgents`. Absent when none. */
  notStartedAgents?: AgentApiNotStartedAgent[];
  attention?: {
    driveByJoinedToPost?: {
      reason?: string;
      muteCommand?: string;
      stillArrives?: string[];
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  /** The target's channel card, when the send named a version this context has not seen. */
  channelCard?: AgentApiChannelCard;
  /** This context saw an older version of `channelCard`. */
  channelCardChanged?: boolean;
  /** A DM target's peer card, when this context has not seen the peer. */
  peerCard?: AgentApiPeerCard;
  /** RFC 082: the card stored with the message (a send with `card`; a replay: its revision now). Absent: no card was stored (an older Server ignores `card` and posts the text). */
  messageCard?: { revision: number; [key: string]: unknown };
  /** A plain `#name` target whose name another channel had before a rename: that channel's current name. */
  reusedNameNote?: { formerChannel: string; [key: string]: unknown };
  /** `raft task reply` only: people who wrote there since this agent's previous message and will not be notified of this reply (not following the task), most recent first, at most 5. Absent when none. */
  notFollowingWriters?: { name: string; lastWroteAt: string; [key: string]: unknown }[];
  [key: string]: unknown;
}

export interface AgentApiSendNotFoundResponse {
  ok: true;
  state: "not_found";
  reconciliation: true;
  [key: string]: unknown;
}

export interface AgentApiSendCommittedResponse {
  ok: true;
  state: "committed";
  messageId: string;
  messageSeq?: number;
  reconciliation: true;
  receiptComplete: false;
  /** RFC 082: the committed message carries a card (its revision now). Absent: no card (a text message, or an older Server). */
  messageCard?: { revision: number; [key: string]: unknown };
  [key: string]: unknown;
}

export type AgentApiSendResponse =
  | AgentApiSendSentResponse
  | AgentApiHeldFreshnessResponse
  | AgentApiSendNotFoundResponse
  | AgentApiSendCommittedResponse;
