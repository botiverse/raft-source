// RaftMessage: one camelCase projection of the wire message envelope, with the
// reply target and the canonical header line computed the same way the CLI
// computes them. `text` is byte-identical to what `raft message check` prints
// for the same envelope, so a runtime can hand it to a model and get the CLI's
// agent experience.

import type { AgentApiMessageEnvelope } from "../agentApiMessageContract";
import { formatAgentMessageLine, formatAgentMessageTarget, parseAgentExternalSender, type AgentExternalSender, type AgentMessageLike } from "../agentMessageText";
import type { RaftHintStyle } from "./hint";

export type RaftSenderType = "human" | "agent" | "system" | "third_party_app" | "unknown";

export interface RaftMessageAttachment {
  id: string;
  filename: string;
}

export interface RaftMessageTask {
  number: number | null;
  status: string | null;
  assigneeName: string | null;
  /**
   * `true` when `assigneeName` is not a live account's own name (a deleted
   * agent, an agent of a closed server, a retired or deleted person): it is
   * text, never a handle, so do not mention or DM it; `text` prints
   * `assignee=unknown` for it, never `@name`. Absent otherwise, and from
   * a Server older than the mark.
   */
  assigneeNoCurrentHandle?: true;
  /** The assignee's id and kind (`human` / `agent`); null when unassigned or not sent. */
  assigneeId: string | null;
  assigneeType: string | null;
}

export interface RaftMessage {
  /** Full message id when the Server sent one. */
  id: string | null;
  /** First 8 characters of the id: the thread suffix an agent uses in targets. */
  shortId: string | null;
  seq: number | null;
  /** Where to reply: `#channel`, `#channel:shortid`, `dm:@peer`, `dm:@peer:shortid`, or `agent-event:shortid`. */
  target: string;
  timestamp: string | null;
  /**
   * `external` is set when the author is not a Raft account (someone mirrored
   * in from another service): its source and display name. `name` is then
   * `+<source>:<display name>`, never a Raft handle.
   *
   * `noCurrentHandle` is `true` when `name` is not a live account's own name
   * (a deleted agent, whose handle may be another agent's now, an agent of a
   * closed server, a retired or deleted person): it is text, never a handle,
   * so do not mention or DM it; `text` prints the fixed word (`former agent` /
   * `former member`) for it. Absent otherwise, and from a Server older than
   * the mark.
   */
  sender: { type: RaftSenderType; name: string | null; description: string | null; external: AgentExternalSender | null; noCurrentHandle?: true };
  content: string;
  attachments: RaftMessageAttachment[];
  /** Whether this message formally @mentions the receiving agent, when the Server said. */
  mentioned: boolean | null;
  task: RaftMessageTask | null;
  thread: { id: string | null; replyCount: number | null };
  /** When the author last edited the message (ISO UTC); absent when it was not edited. `text` then says `edited=<UTC>` in its header. */
  editedAt?: string;
  /** When the message was deleted (ISO UTC); absent otherwise. `content` is then the Server's placeholder sentence, and `text` says `deleted=<UTC>`. */
  deletedAt?: string;
  /** Canonical agent-readable line: `[target=… msg=… time=… type=… frames=1] @sender: content`, then Raft's attached frames (agentText/attachedFrames.ts). */
  text: string;
  /** The wire envelope, for fields this projection does not name. */
  raw: AgentApiMessageEnvelope;
}

function senderType(value: unknown): RaftSenderType {
  return value === "human" || value === "agent" || value === "system" || value === "third_party_app" ? value : "unknown";
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** An ISO time the Server sent, or undefined when the value is not a time that parses. */
function isoTime(value: unknown): string | undefined {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * `delegated_by` of a camel row's `delegatedBy` label (`{ name, deleted, … }`), or null. The Server's mark
 * (`no_current_handle`) goes with the name; `deleted: true`, which the label has always carried, is read as the same
 * mark, so a row from a Server older than the field prints no handle for a deleted assistant either.
 */
function agentDelegatedByOfCamelRow(label: unknown): { name: string; no_current_handle?: boolean } | null {
  if (!label || typeof label !== "object") return null;
  const { name, no_current_handle: mark, deleted } = label as { name?: unknown; no_current_handle?: unknown; deleted?: unknown };
  if (!name) return null;
  return { name: String(name), ...(mark === true || deleted === true ? { no_current_handle: true } : {}) };
}

/** Normalise an envelope (snake_case wire keys win, camelCase legacy keys fill in) into the formatter's shape. */
export function toAgentMessageLike(envelope: AgentApiMessageEnvelope): AgentMessageLike {
  const raw = envelope as Record<string, unknown>;
  return {
    ...raw,
    message_id: envelope.message_id ?? envelope.id,
    timestamp: envelope.timestamp ?? envelope.createdAt,
    sender_type: envelope.sender_type ?? envelope.senderType,
    sender_name: envelope.sender_name ?? envelope.senderName,
    sender_description: envelope.sender_description ?? envelope.senderDescription ?? null,
    sender_origin: envelope.sender_origin ?? envelope.senderOrigin ?? null,
    sender_timezone: envelope.sender_timezone ?? envelope.senderTimezone ?? null,
    // The Server's mark on the sender's name (not a live account's own): either shape, so the writer prints the fixed word, never the name.
    ...(envelope.sender_no_current_handle === true || envelope.senderNoCurrentHandle === true ? { sender_no_current_handle: true } : {}),
    delegated_by: envelope.delegated_by ?? agentDelegatedByOfCamelRow((envelope as { delegatedBy?: unknown }).delegatedBy),
    // Raft voice calls: a history read carries the row's `voiceCallId`.
    posted_by: envelope.posted_by ?? (envelope.voiceCallId ? "voice_call" : null),
    task_status: envelope.task_status ?? envelope.taskStatus ?? null,
    task_number: envelope.task_number ?? envelope.taskNumber ?? null,
    task_assignee_id: envelope.task_assignee_id ?? envelope.taskAssigneeId ?? null,
    task_assignee_type: envelope.task_assignee_type ?? envelope.taskAssigneeType ?? null,
    task_assignee_name: envelope.task_assignee_name ?? envelope.taskAssigneeName ?? null,
    // The Server's mark on that name (not a live account's own): either shape, so the writer never prints it as a handle.
    ...(envelope.task_assignee_no_current_handle === true || envelope.taskAssigneeNoCurrentHandle === true ? { task_assignee_no_current_handle: true } : {}),
    // Edited or deleted (history rows spell them camelCase): `edited=` / `deleted=` in the header.
    edited_at: envelope.edited_at ?? envelope.editedAt ?? null,
    deleted_at: envelope.deleted_at ?? envelope.deletedAt ?? null,
    task_current_projection: envelope.task_current_projection ?? envelope.taskCurrentProjection ?? null,
    source_tasks: Array.isArray(envelope.source_tasks) ? envelope.source_tasks : null,
  } as AgentMessageLike;
}

/**
 * An envelope carries a reply target only when it names its conversation
 * (`channel_type` + `channel_name`, or a third-party event). Some Server
 * responses embed bare envelopes (for example `recentUnread: [{ content }]`);
 * those must not be rendered with a made-up target.
 */
export function hasAgentMessageIdentity(envelope: AgentApiMessageEnvelope): boolean {
  const like = toAgentMessageLike(envelope);
  if (like.third_party_event) return true;
  if (typeof like.channel_type !== "string" || typeof like.channel_name !== "string" || !like.channel_name) return false;
  if (like.channel_type === "thread" && !like.parent_channel_name) return false;
  return true;
}

/** Project one envelope; `null` when it has no conversation identity (skip it rather than render `#undefined`). */
export function projectRaftMessage(envelope: AgentApiMessageEnvelope, style: RaftHintStyle = "cli"): RaftMessage | null {
  if (!hasAgentMessageIdentity(envelope)) return null;
  const like = toAgentMessageLike(envelope);
  const id = nullableString(like.message_id);
  const taskNumber = nullableNumber(like.task_number);
  const taskStatus = nullableString(like.task_status);
  const raw = envelope as Record<string, unknown>;
  return {
    id,
    shortId: id ? id.slice(0, 8) : null,
    seq: nullableNumber(envelope.seq),
    target: formatAgentMessageTarget(like),
    timestamp: nullableString(like.timestamp),
    sender: {
      type: senderType(like.sender_type),
      name: nullableString(like.sender_name),
      description: nullableString(like.sender_description),
      external: parseAgentExternalSender(like.external_sender),
      ...(like.sender_no_current_handle === true ? { noCurrentHandle: true as const } : {}),
    },
    content: envelope.content ?? "",
    attachments: (envelope.attachments ?? []).map((a) => ({ id: a.id, filename: a.filename })),
    mentioned: typeof raw.mentioned === "boolean" ? raw.mentioned : null,
    task: taskNumber !== null || taskStatus !== null
      ? {
          number: taskNumber,
          status: taskStatus,
          assigneeName: nullableString(like.task_assignee_name),
          ...(like.task_assignee_no_current_handle === true ? { assigneeNoCurrentHandle: true as const } : {}),
          assigneeId: nullableString(like.task_assignee_id),
          assigneeType: nullableString(like.task_assignee_type),
        }
      : null,
    thread: { id: nullableString(envelope.threadId), replyCount: nullableNumber(envelope.replyCount) },
    ...(isoTime(like.edited_at) && { editedAt: isoTime(like.edited_at) }),
    ...(isoTime(like.deleted_at) && { deletedAt: isoTime(like.deleted_at) }),
    text: formatAgentMessageLine(like, style),
    raw: envelope,
  };
}

export function sortBySeq<T extends { seq: number | null }>(messages: readonly T[]): T[] {
  return [...messages].sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER));
}

/** Project a list, skipping envelopes without a conversation identity. */
export function projectRaftMessages(envelopes: readonly AgentApiMessageEnvelope[], style: RaftHintStyle = "cli"): RaftMessage[] {
  return envelopes.map((envelope) => projectRaftMessage(envelope, style)).filter((m): m is RaftMessage => m !== null);
}

/** The conversation fields a target string names; `null` for a shape this cannot read. */
function identityFromTarget(target: string): Record<string, string> | null {
  const dm = /^dm:@([^:\s]+)(?::([^:\s]+))?$/.exec(target);
  if (dm) {
    return dm[2]
      ? { channel_type: "thread", channel_name: dm[2], parent_channel_name: dm[1]!, parent_channel_type: "dm" }
      : { channel_type: "dm", channel_name: dm[1]! };
  }
  // A lounge's channel name is not in its target: the lounge field carries the address.
  const lounge = /^lounge:@([^:\s]+)(?::([^:\s]+))?$/i.exec(target);
  if (lounge) {
    return lounge[2]
      ? { channel_type: "thread", channel_name: lounge[2], parent_channel_name: lounge[1]!, parent_channel_type: "channel", lounge_agent_name: lounge[1]! }
      : { channel_type: "channel", channel_name: lounge[1]!, lounge_agent_name: lounge[1]! };
  }
  const channel = /^#([^:\s]+)(?::([^:\s]+))?$/.exec(target);
  if (channel) {
    return channel[2]
      ? { channel_type: "thread", channel_name: channel[2], parent_channel_name: channel[1]!, parent_channel_type: "channel" }
      : { channel_type: "channel", channel_name: channel[1]! };
  }
  return null;
}

/**
 * Project envelopes that all belong to one known conversation. Some Server
 * responses (held previews) send envelopes without conversation fields
 * because the request already named the target; fill them from `target`
 * instead of dropping the message.
 */
export function projectRaftMessagesInTarget(envelopes: readonly AgentApiMessageEnvelope[], target: string, style: RaftHintStyle = "cli"): RaftMessage[] {
  const identity = identityFromTarget(target);
  return envelopes
    .map((envelope) => projectRaftMessage(
      identity && !hasAgentMessageIdentity(envelope) ? { ...envelope, ...identity } as AgentApiMessageEnvelope : envelope,
      style,
    ))
    .filter((m): m is RaftMessage => m !== null);
}
