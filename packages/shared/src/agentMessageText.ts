// Canonical agent-facing message text: the `[target=… msg=… time=… type=…]`
// header line and the target string an agent replies to.
//
// This is an AX contract, not an implementation detail: the daemon-managed
// runner, the CLI (`raft message check` / `read`), and the SDK all hand the
// model this exact shape, so an agent sees one world regardless of transport.
// The CLI wraps these functions in `axSurface()` for the AX surfaces manifest;
// the SDK exposes them as `message.text`. Behaviour is pinned by
// `packages/cli/src/commands/message/_format.test.ts`.

import { AGENT_BODY_LINE_SEPARATOR, foldAgentOneLineText } from "./oneLinePreview";
import { formatAgentReplyAffordanceSuffix } from "./agentInbox";
import { formatHint, RAFT_HINTS, type RaftHintStyle } from "./agentOps/hint";
import { formatRaftChannelTaskRef, formatRaftDmTaskRef, formatRaftLoungeTaskRef, type RaftTargetString } from "./raftRefs";
import { formatAgentTaskRef } from "./agentText/taskRef";
import { agentSystemAppEventPartsPrint, agentSystemPartsPrint, type AgentSystemPartsPrint } from "./agentText/systemParts";
import { RAFT_MESSAGE_FRAMES_WRITING, raftLineTextIsUnsafe } from "./agentText/attachedFrames";
import {
  formatRaftAttachedFrames,
  formatRaftMessageHeader,
  formatRaftUnderFrames,
  raftDelegatedBySlot,
  raftMessageCanBeFramed,
  raftHoldsLineBreak,
  raftMessageHeaderLeadSlots,
  raftOneLineValue,
  raftPostedBySlot,
  raftTaskFrameInput,
  type RaftMessageHeaderSlot,
  type RaftTaskFrameInput,
  type RaftUnderFramesInput,
} from "./agentText/attachedFramesWrite";
import { taskRefConversationTarget } from "./raftRefs";
import { validateServerSlugReferenceReason } from "./serverSlugValidation";
import { renderThirdPartyEventPayload } from "./thirdPartyInertRenderer";
import { formatUtcTimestamp } from "./utcTimestamp";
import { externalProviderCapabilities } from "./externalProviderCapabilities";
import type { AgentMessageCardMarker } from "./messageCard";
import type { AgentMessageUiMarker } from "./messageUi";
import type { AgentApiMessageReaction } from "./agentApiMessageContract";
import type { AgentInboxItemPushedRow } from "./agentInboxItemRow";

export interface AgentMessageTaskCurrentProjectionLike {
  title?: string;
  description?: string | null;
  revision?: number;
  superseded?: boolean;
  amendedAt?: string | null;
  amended_at?: string | null;
  amendedByType?: string | null;
  amended_by_type?: string | null;
  amendedByName?: string | null;
  amended_by_name?: string | null;
  /** `true`: the Server says the editor's name is not a live account's own name (deleted, retired, or none): never written as a handle. */
  amendedByNoCurrentHandle?: boolean;
  amended_by_no_current_handle?: boolean;
  source?: string;
}

/**
 * Prefix every continuation line of a quoted body with `  │ `, so body text
 * never reaches column 0. Structural lines (`[target=…]` / `[1/5 seq=…]` headers,
 * read cursors, footers) always start at column 0, so a line-anchored reader
 * (`grep '^\['`) cannot be handed a forged one by message content. The `│` is
 * non-whitespace on purpose: a reader that trims each line still sees it. It is
 * the same quote marker as the freshness-hold digest previews. Remove the first
 * four characters after each line separator to recover the original body.
 */
export const AGENT_BODY_CONTINUATION_PREFIX = "  │ ";
/**
 * The lead of a later line of Raft's own text under a `type=system` message
 * in the frames writing: two spaces, U+21B3, one space (6 bytes in UTF-8, as
 * AGENT_BODY_CONTINUATION_PREFIX is, so a message measures the same either
 * way). Printed only by formatAgentSystemBody, from lines the Server flagged
 * and the reader checked (agentText/systemParts.ts); read only directly under
 * a framed `type=system` header, or the framed header of a Raft system app's
 * event (`type=third_party_app`, formatAgentSystemAppEventLine), before its
 * first frame (agentText/attachedFrames.ts raftMessageHeaderTakesRaftLines).
 * Anywhere else it means nothing.
 */
export const AGENT_RAFT_LINE_PREFIX = "  ↳ ";
/** The text of a later line of Raft's own (`  ↳ …`), or null when the line is not one: it does not start with the lead, or it holds what no such line does. The caller knows where the line stands. */
export function agentRaftLineText(line: string): string | null {
  if (!line.startsWith(AGENT_RAFT_LINE_PREFIX)) return null;
  const text = line.slice(AGENT_RAFT_LINE_PREFIX.length);
  return text.length > 0 && !raftLineTextIsUnsafe(text) ? text : null;
}
export { AGENT_BODY_LINE_SEPARATOR, foldAgentOneLineText };
const AGENT_BODY_LINE_SEPARATOR_GLOBAL = new RegExp(AGENT_BODY_LINE_SEPARATOR.source, "g");
export function indentAgentBodyContinuationLines(text: string): string {
  // The separator itself is kept, so removing the prefix restores the exact body.
  return text.replace(AGENT_BODY_LINE_SEPARATOR_GLOBAL, (separator) => `${separator}${AGENT_BODY_CONTINUATION_PREFIX}`);
}

/**
 * An app event's content as `raft message check` and an `inbox read` page
 * print it: every line after the first behind `  │ `, as live delivery prints
 * it. A system app's later line that already stands behind the prefix is left
 * as it is: the Server's `inbox read` entry of a system app's several-line
 * summary arrives so (inboxReadAppEntry, written for readers that printed
 * those lines as they came), and is not quoted twice.
 */
function indentAgentEventContinuationLines(text: string, systemApp: boolean): string {
  // Only a Raft system app's entry arrives so (`system_app`, which only the Server sets, from the event's row):
  // an external App's line always takes the prefix, whatever it begins with, as in live delivery.
  if (!systemApp) return indentAgentBodyContinuationLines(text);
  return text.replace(AGENT_BODY_LINE_SEPARATOR_GLOBAL, (separator: string, offset: number) => (
    text.startsWith(AGENT_BODY_CONTINUATION_PREFIX, offset + separator.length) ? separator : `${separator}${AGENT_BODY_CONTINUATION_PREFIX}`
  ));
}

/**
 * A system message's body as its parts print it (agentSystemPartsPrint):
 * Raft's first line, then each later line of Raft's own behind `  ↳ `. A
 * message with no such line prints its sentence as any body, later lines
 * behind `  │ `.
 */
export function formatAgentSystemBody(system: AgentSystemPartsPrint): string {
  return `${indentAgentBodyContinuationLines(system.sentence)}${system.lines.map((line) => `\n${AGENT_RAFT_LINE_PREFIX}${line}`).join("")}`;
}

/**
 * Someone else's text as a quoted block: every line behind `  │ `, the first
 * too, so none of it stands on a line Raft writes. The caller puts it on a
 * line of its own, under the label.
 */
export function quoteAgentBodyLines(text: string): string {
  return `${AGENT_BODY_CONTINUATION_PREFIX}${indentAgentBodyContinuationLines(text)}`;
}

/**
 * Input normalization for free text agents will read: every universal line
 * separator becomes `replacement`: `"\n"` for a field that keeps its lines (a
 * description, so the one break renderers quote is the only kind stored),
 * `" "` for one that doesn't (a display name, a filename, a title).
 */
export function replaceAgentLineBreaks(text: string, replacement: "\n" | " "): string {
  return text.replace(AGENT_BODY_LINE_SEPARATOR_GLOBAL, replacement);
}

/**
 * Free text quoted on one line, its line breaks kept visible: JSON's escapes
 * (`\n`, `\"`, …), plus the line separators JSON leaves bare (NEL, U+2028,
 * U+2029). A person's answer to a question card; a page's own text in a
 * publish check (folded first: foldAgentOneLineText).
 */
export function quoteAgentOneLineText(text: string): string {
  return JSON.stringify(text).replace(/[\u0085\u2028\u2029]/g, (separator) => `\\u${separator.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * Task v2: one task whose `source_message_id` is the rendered chat message.
 * Present (as `source_tasks`) only on servers with task v2 conversations; the
 * pre-v2 single `task_*` fields keep their exact shape elsewhere.
 */
export interface AgentMessageSourceTaskLike {
  number: number;
  status: string;
  assignee_type?: string | null;
  assignee_id?: string | null;
  assignee_name?: string | null;
  /** `true`: the Server says the assignee's name is not a live account's own name: never written as a handle. */
  assignee_no_current_handle?: boolean;
}

/**
 * `[tasks #proj:#2 in_progress @cody, #proj:#4 todo]` — every task hanging
 * under a chat message (task v2). `conversationTarget` is where the message
 * lives (`#proj`, `dm:@peer`); each task is named by its ref there. Without
 * one (or for a thread target) the bare `#2` is printed.
 */
export function formatAgentSourceTasksSuffix(
  tasks: readonly AgentMessageSourceTaskLike[] | null | undefined,
  conversationTarget?: string | null,
): string {
  if (!tasks?.length) return "";
  const entries = tasks.map((task) => {
    // An assignee the Server marks as not a live account is named like one it could not name: the name is no one's handle now.
    const assignee = task.assignee_id
      ? task.assignee_name && task.assignee_no_current_handle !== true ? ` @${raftOneLineValue(task.assignee_name)}` : " unknown"
      : "";
    // Each value is one that may not hold a line break (raftOneLineValue): the ref (a board's name and the number), the status, the assignee.
    const label = raftOneLineValue((conversationTarget ? formatAgentTaskRef(conversationTarget, task.number) : null) ?? `#${task.number}`);
    return `${label} ${raftOneLineValue(String(task.status))}${assignee}`;
  });
  return ` [tasks ${entries.join(", ")}]`;
}

/**
 * #wg-ax:#60: attached to the first delivered message of a conversation in a
 * newest-first cold-start catch-up batch when older unread rows in that
 * conversation were skipped (and now count as read once this batch is acked).
 */
export interface AgentMessageCatchupSkippedEarlier {
  count: number;
  before_seq: number;
}

/**
 * One-line notice rendered directly above the first delivered message of a
 * conversation when newest-first catch-up skipped earlier unread messages
 * (#wg-ax:#60). Uses `RAFT_HINTS.messageRead` so CLI and tool surfaces stay
 * aligned (including task conversations via `raft task read`).
 */
export function formatCatchupSkippedEarlierLine(
  skipped: AgentMessageCatchupSkippedEarlier | null | undefined,
  target: string,
  style: RaftHintStyle = "cli",
): string {
  if (!skipped || !Number.isInteger(skipped.count) || skipped.count <= 0 || !Number.isInteger(skipped.before_seq) || skipped.before_seq <= 0) {
    return "";
  }
  const readCmd = formatHint(RAFT_HINTS.messageRead({ target, before: skipped.before_seq }), style);
  if (skipped.count === 1) {
    return `1 earlier message here wasn't sent and now counts as read. To read it: ${readCmd}`;
  }
  return `${skipped.count} earlier messages here weren't sent and now count as read. To read them: ${readCmd}`;
}

/** The wire-shaped message fields the canonical text reads. Extra keys are ignored. */
export interface AgentMessageLike {
  /** A system message's text cut into Raft's segments and its quoted values (agentText/systemParts.ts AgentSystemPart[]); `content` is still the whole string. Checked when printed. */
  system_parts?: unknown;
  /** #wg-ax:#60: earlier unread rows skipped by newest-first cold-start catch-up, printed directly above this message. */
  catchup_skipped_earlier?: AgentMessageCatchupSkippedEarlier;
  /** Worker v1, set by the daemon only: a Worker's note, printed under this message (formatWorkerNoteLine). */
  worker_note?: { worker: string; endedAt: string; text: string };
  /** Worker v1, set by the daemon only: this message is in the thread a task was asked in, and that task is with a Worker (formatWorkerSourceLine). */
  worker_source?: { worker: string; task: string; since?: string };
  /** Worker v1, set by the daemon only: a person's message its Worker did not answer in time, handed back to the parent (formatWorkerHandedLine). */
  worker_handed?: WorkerHandedNote;
  /** Worker v1, set by the daemon only: a person's message a Worker took and ended without answering, handed back (formatWorkerUnansweredLine). */
  worker_unanswered?: { worker: string };
  /**
   * Set by the client, never on the wire: the message's target when its own
   * channel fields don't carry it. An `inbox read` page of a conversation
   * returns history rows with only `channelId`; the page's canonical `target`
   * is the address (RFC 081).
   */
  display_target?: string;
  channel_type?: string;
  channel_name?: string;
  parent_channel_type?: string;
  parent_channel_name?: string;
  /**
   * The message is in an Agent Lounge (or a thread / task conversation under
   * one): the lounge's agent's current name. Its target is then
   * `lounge:@<name>` (`lounge:@<name>:<short>`, `lounge:@<name>:#7`) rather
   * than the lounge channel's `#name`, which still resolves too.
   */
  lounge_agent_name?: string | null;
  message_id?: string;
  timestamp?: string;
  sender_type?: string;
  sender_name?: string;
  sender_description?: string | null;
  /**
   * Where an outside sender is from (AgentSenderOrigin), in place of the
   * description the Server withholds from this reader. Wire data: read it
   * through parseAgentSenderOrigin.
   */
  sender_origin?: unknown;
  /**
   * The author is not a Raft account (AgentExternalSender): rendered
   * `slack:"Cindy Z"`, never `@…`. Wire data: read it through
   * parseAgentExternalSender.
   */
  external_sender?: unknown;
  /** IANA zone of a human web sender; transport only, not rendered yet. */
  sender_timezone?: string | null;
  /**
   * `true`: the Server says `sender_name` is not a live account's own name (a deleted agent's, whose handle may be
   * another agent's now; a deleted or retired person's; a nameless person's stand-in): never written as a handle. The
   * sender is then printed as the fixed word of formatAgentFormerSender, with no description, zone or origin.
   */
  sender_no_current_handle?: boolean;
  /** RFC 077: the personal assistant that sent this as its owner (the sender). `no_current_handle: true`: that assistant is not a live account; it reads `delegated_by=<unresolved>`, its name printed nowhere. */
  delegated_by?: { name: string; no_current_handle?: boolean } | null;
  /**
   * Raft voice calls: posted in the sender agent's name by something else
   * (`voice_call`: the voice model, steered by the caller). Rendered
   * `posted_by=voice_call`, so an agent never takes it for its own words.
   */
  posted_by?: string | null;
  /** RFC 082: a card message's revision, when it last changed, and the card's text (markdown); the body is its fallback text. */
  message_card?: AgentMessageCardMarker | null;
  /** #proj-chat:#74: the message carries a generated view; rendered as a `[raft ui …]` frame under the body, never its source. */
  message_ui?: AgentMessageUiMarker | null;
  /** When the author last edited the message (ISO); rendered `edited=<UTC>`. Absent or null when it was not edited. */
  edited_at?: string | null;
  /** When the message was deleted (ISO); rendered `deleted=<UTC>`, and `content` is the Server's placeholder sentence. Absent or null otherwise. */
  deleted_at?: string | null;
  /** An action card's state as `raft action view` says it (AgentMessageActionCardStatus); one line under the message. */
  action_card?: AgentMessageActionCardStatus | null;
  content?: string;
  attachments?: Array<{ id: string; filename: string }>;
  task_status?: string | null;
  task_number?: number | null;
  task_assignee_id?: string | null;
  task_assignee_type?: string | null;
  task_assignee_name?: string | null;
  /** `true`: the Server says the assignee's name is not a live account's own name: never written as a handle. */
  task_assignee_no_current_handle?: boolean;
  task_current_projection?: AgentMessageTaskCurrentProjectionLike | null;
  /** Task v2: every task hanging under this chat message (servers with task v2 conversations only). */
  source_tasks?: AgentMessageSourceTaskLike[] | null;
  /**
   * Task v2: set when the message is in a task's own conversation (delivered
   * as `channel_type: "thread"` under the task's channel): the task number.
   * The message's target is then the task ref (`#channel:#7`).
   */
  task_conversation_number?: number | null;
  /** The message's reactions, one entry per emoji (AgentApiMessageEnvelope.reactions); printed under it (formatAgentMessageReactionsLine). */
  reactions?: AgentApiMessageReaction[] | null;
  non_member_mention?: boolean;
  third_party_event?: {
    id: string;
    kind: string;
    client_id: string;
    client_name: string;
    external_event_id?: string | null;
    /** Absent on an `inbox read` entry, which carries no raw data (RFC 081). */
    payload_hash?: string;
    payload?: Record<string, unknown>;
    /** Raft's own system app wrote it (set by the Server from the row): payload as written. */
    system_app?: string;
    /** RFC 081, pushed to the daemon: the inbox item it is listed under (`app:<client_id>[/<object.ref>]`), when it is one. */
    inbox_item_target?: string;
    /** #wg-ax:#24, with inbox_item_target: that item's unread events when it was pushed, those that joined it without a wake included. */
    inbox_item_unread?: number;
    /** RFC 081 §15.3, with inbox_item_target: what the wake-up's item row shows of this event (AgentMessage's `inbox_item_row`). */
    inbox_item_row?: AgentInboxItemPushedRow;
    /** With inbox_item_target, pushed to the daemon: the conversation it is about, where the agent can open it (AgentMessage's `related_target`). */
    related_target?: string;
    expires_at: string;
    source?: {
      client_id?: string;
      client_name?: string;
      oauth_client_id?: string;
      access_token_id_hash?: string | null;
      resource?: string;
    };
  };
  [key: string]: unknown;
}

/**
 * Task v2: the task ref (`#channel:#7`, `dm:@peer:#7`) of a message in a
 * task's own conversation; null for every other message.
 */
export type AgentMessageTaskConversationFields = Pick<AgentMessageLike, "channel_type" | "parent_channel_name" | "parent_channel_type" | "task_conversation_number" | "lounge_agent_name">;

export function formatAgentMessageTaskRef(m: AgentMessageTaskConversationFields): RaftTargetString | null {
  const taskNumber = m.task_conversation_number;
  if (m.channel_type !== "thread" || !m.parent_channel_name || typeof taskNumber !== "number" || !Number.isInteger(taskNumber) || taskNumber <= 0) {
    return null;
  }
  if (m.lounge_agent_name && m.parent_channel_type !== "dm") return formatRaftLoungeTaskRef(m.lounge_agent_name, taskNumber);
  return m.parent_channel_type === "dm"
    ? formatRaftDmTaskRef(m.parent_channel_name, taskNumber)
    : formatRaftChannelTaskRef(m.parent_channel_name, taskNumber);
}

/**
 * ` [task conversation — reply: raft task reply "#proj:#7"]` after a message
 * in a task's own conversation: a task is replied to with `raft task reply`,
 * never `raft message send`.
 */
export function formatAgentTaskReplySuffix(m: AgentMessageTaskConversationFields, style: RaftHintStyle = "cli"): string {
  const ref = formatAgentMessageTaskRef(m);
  // The ref holds the parent conversation's name: one with a line break in it is not printed (raftOneLineValue).
  return ref ? ` [task conversation — reply: ${formatHint(RAFT_HINTS.taskReply(raftOneLineValue(ref)), style)}]` : "";
}

/**
 * The target an agent passes back to reply where a message came from:
 * `#channel`, `#channel:shortid`, `dm:@peer`, `dm:@peer:shortid`,
 * `lounge:@agent`, `lounge:@agent:shortid` (lounge_agent_name), the task
 * ref `#channel:#7` / `dm:@peer:#7` for a task's own conversation (task v2),
 * or `agent-event:shortid` for third-party app events.
 */
export function formatAgentMessageTarget(m: AgentMessageLike): RaftTargetString {
  if (m.third_party_event) {
    return `agent-event:${thirdPartyEventShortId(m.third_party_event)}` as RaftTargetString;
  }
  if (m.display_target) return m.display_target as RaftTargetString;
  const taskRef = formatAgentMessageTaskRef(m);
  if (taskRef) return taskRef;
  if (m.channel_type === "thread" && m.parent_channel_name) {
    const shortId = m.channel_name?.startsWith("thread-") ? m.channel_name.slice(7) : m.channel_name;
    if (m.parent_channel_type === "dm") {
      return `dm:@${m.parent_channel_name}:${shortId}` as RaftTargetString;
    }
    if (m.lounge_agent_name) return `lounge:@${m.lounge_agent_name}:${shortId}` as RaftTargetString;
    return `#${m.parent_channel_name}:${shortId}` as RaftTargetString;
  }
  if (m.channel_type === "dm") {
    return `dm:@${m.channel_name}` as RaftTargetString;
  }
  if (m.lounge_agent_name) return `lounge:@${m.lounge_agent_name}` as RaftTargetString;
  return `#${m.channel_name}` as RaftTargetString;
}

/**
 * An author that is not a Raft account: someone mirrored in from another
 * service (a Slack-bridged message today; any bridge, import or webhook
 * author). `display_name` is that service's free text, so it is never a Raft
 * handle and is never written after `@`.
 *
 * `source` is a closed set: `slack`, `feishu`, or `external` for any other service. A
 * reader that meets a source it does not know prints `sender_name` as it would
 * for any sender; the Server keeps that value outside the handle charset too
 * (formatAgentExternalSenderName).
 */
export const AGENT_EXTERNAL_SENDER_SOURCES = ["slack", "feishu", "external"] as const;
export type AgentExternalSenderSource = (typeof AGENT_EXTERNAL_SENDER_SOURCES)[number];
export interface AgentExternalSender {
  source: AgentExternalSenderSource;
  display_name: string;
}

/** Longest external display name agents are handed, in code points: the limit of a Raft account's own display name. */
export const AGENT_EXTERNAL_SENDER_DISPLAY_NAME_MAX = 80;
/** What stands for a display name that has no printable text left. */
export const AGENT_EXTERNAL_SENDER_UNNAMED = "unknown";

const AGENT_EXTERNAL_SENDER_INVISIBLE = /[\p{Cc}\p{Cf}]/gu;
/**
 * Characters Raft's own text gives a meaning to, removed from an external
 * display name: `@` and `#` (a mention, a channel or task ref), `:` and `+`
 * (the sender name's own `+<source>:` form, `dm:` and the other ref
 * prefixes), `[` `]` (a header bracket), `│` (the body quote marker), and
 * the dashes `—` `–` `―` (U+2014, U+2013, U+2015): `—` is how Raft's own text
 * separates a sender from Raft's label for them, so an outside name must not
 * contain it.
 */
const AGENT_EXTERNAL_SENDER_RESERVED = /[@#:+[\]│\u2014\u2013\u2015]/g;

/**
 * An external display name as agents read it, in `sender_name` and in
 * `external_sender.display_name` alike (the name as the other service wrote
 * it stays in the database): in Unicode NFKC (so a fullwidth or other
 * compatibility form of a reserved character is that character, and is
 * removed), one line (every line separator and run of whitespace is one
 * space), no control or format characters, none of the characters Raft's text
 * gives a meaning to, at most AGENT_EXTERNAL_SENDER_DISPLAY_NAME_MAX code
 * points; AGENT_EXTERNAL_SENDER_UNNAMED when nothing is left.
 *
 * NFKC is applied again after the removals: taking a character out can leave
 * a letter next to a combining mark, and a cleaned name must clean to itself.
 */
export function normalizeAgentExternalSenderDisplayName(displayName: string): string {
  const kept = foldAgentOneLineText(displayName.normalize("NFKC"))
    .replace(AGENT_EXTERNAL_SENDER_INVISIBLE, "")
    .replace(AGENT_EXTERNAL_SENDER_RESERVED, "")
    .normalize("NFKC");
  const capped = Array.from(foldAgentOneLineText(kept)).slice(0, AGENT_EXTERNAL_SENDER_DISPLAY_NAME_MAX).join("").trimEnd();
  return capped || AGENT_EXTERNAL_SENDER_UNNAMED;
}

/** The service an external author's provider is read as: `slack`, `feishu`, or `external` for every other one. */
export function agentExternalSenderSourceOf(provider: string | null | undefined): AgentExternalSenderSource {
  return externalProviderCapabilities(provider).agentSenderSource;
}

/** The structured author the Server puts on a message whose author is not a Raft account. */
export function toAgentExternalSender(provider: string | null | undefined, displayName: string): AgentExternalSender {
  return { source: agentExternalSenderSourceOf(provider), display_name: normalizeAgentExternalSenderDisplayName(displayName) };
}

/**
 * The `sender_name` of an external author: `+slack:Cindy Z`. The one place
 * that form is written. A reader that prints `@` + sender_name prints
 * `@+slack:Cindy Z`: `+` cannot start a handle and the display name holds no
 * `@`, `#` or `:`, so Raft's ref grammar (raftRefs.ts) finds no mention and no
 * ref of any kind in it.
 */
export function formatAgentExternalSenderName(sender: AgentExternalSender): string {
  return `+${sender.source}:${sender.display_name}`;
}

/** A wire `external_sender`; null for anything else (a later source included). */
export function parseAgentExternalSender(value: unknown): AgentExternalSender | null {
  if (!value || typeof value !== "object") return null;
  const wire = value as { source?: unknown; display_name?: unknown };
  const source = AGENT_EXTERNAL_SENDER_SOURCES.find((known) => known === wire.source);
  if (!source || typeof wire.display_name !== "string") return null;
  return { source, display_name: normalizeAgentExternalSenderDisplayName(wire.display_name) };
}

/** An external author as agents read one: `slack:"Cindy Z"`, the name quoted on one line. */
export function formatAgentExternalSenderText(sender: AgentExternalSender): string {
  return `${sender.source}:${quoteAgentOneLineText(sender.display_name)}`;
}

/**
 * Who a message is from, wherever agents read a sender: `@name` for a Raft
 * account, `slack:"Cindy Z"` for an external author (the message's
 * `external_sender`, narrowed by parseAgentExternalSender where it was read).
 * An external author's name comes from the structured field only; `name` is
 * not read for one.
 */
export function formatAgentSenderRef(name: string, externalSender?: AgentExternalSender | null, former?: AgentFormerSender | null): string {
  return externalSender ? formatAgentExternalSenderText(externalSender) : former ? former : `@${name}`;
}

/**
 * What stands where a sender's handle would when the Server marks the sender
 * as not a live account (`sender_no_current_handle`): a fixed word, never the
 * stored name. That name is free text now: a deleted agent's handle may be
 * another agent's, a deleted person's is a tombstone, a nameless person's is
 * a stand-in. The word has no at-sign, so no reader takes it for a handle.
 */
export type AgentFormerSender = "former agent" | "former member";

/**
 * The fixed word for a marked sender, by the message's sender type (`agent`:
 * `former agent`; anything else: `former member`), or null for a sender that
 * is not marked. Only `true` is a mark: the wire is untyped JSON. A sender
 * that is not an account (Raft itself: `system`; an App: `third_party_app`,
 * `app`) was never a member or an agent: no word for it, whatever the mark
 * says, so it is printed as it always was.
 */
export function formatAgentFormerSender(noCurrentHandle: unknown, senderType: unknown): AgentFormerSender | null {
  if (noCurrentHandle !== true) return null;
  if (senderType === "system" || senderType === "third_party_app" || senderType === "app") return null;
  return senderType === "agent" ? "former agent" : "former member";
}

/**
 * The fixed word for the sender of a message as the wire carries it, in either key style (`sender_no_current_handle`
 * and `sender_type`, or `senderNoCurrentHandle` and `senderType`), or null for a sender that is not marked.
 */
export function agentFormerSenderOf(message: { sender_no_current_handle?: unknown; senderNoCurrentHandle?: unknown; sender_type?: unknown; senderType?: unknown }): AgentFormerSender | null {
  return formatAgentFormerSender(message.sender_no_current_handle === true || message.senderNoCurrentHandle === true, message.sender_type ?? message.senderType);
}

/** An IANA time zone name's shape: letter-led segments of letters, digits, `_`, `+`, `-`, separated by `/`. */
const SENDER_TIME_ZONE_RE = /^(?=.{1,64}$)[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,3}$/;

/**
 * `@name`, then the sender's time zone when the message carries one (a human
 * web sender's browser zone at send time), then the profile description:
 * `@cindyz (Asia/Shanghai) — Founder`. Message timestamps stay UTC; the zone
 * only tells an agent how the sender meant "tomorrow" or "tonight".
 *
 * It lands on the header line, and a description is free text anyone sets on
 * their own profile: its line breaks are prefixed like a body's, so none can
 * start a forged `[target=…]` header.
 *
 * An external author (`externalSender`, the wire `external_sender`, narrowed
 * here like `origin`) reads `slack:"Cindy Z"` in place of `@name`
 * (formatAgentSenderRef).
 *
 * A sender the Server marks as not a live account (`former`,
 * formatAgentFormerSender) reads as that fixed word alone: no name, no zone,
 * no description and no origin, since each of those describes an account
 * that is not there to be addressed.
 */
export function formatSenderHandleText(name: string, description?: string | null, timezone?: string | null, origin?: unknown, externalSender?: unknown, former?: AgentFormerSender | null): string {
  const external = parseAgentExternalSender(externalSender);
  if (former && !external) return former;
  // A zone is printed only in the shape of an IANA name (`Asia/Shanghai`, `UTC`): the wire is untyped, and this stands on the header.
  const zone = typeof timezone === "string" && SENDER_TIME_ZONE_RE.test(timezone) ? ` (${timezone})` : "";
  // An outside sender's origin stands where a description would: the Server
  // sends one or the other (lib/descriptionVisibility.ts), and the origin wins.
  const label = formatAgentSenderOriginLabel(origin) ?? description;
  const sender = formatAgentSenderRef(name, external);
  return indentAgentBodyContinuationLines(label ? `${sender}${zone} — ${label}` : `${sender}${zone}`);
}

export function formatAgentSenderHandle(m: AgentMessageLike): string {
  return formatSenderHandleText(m.sender_name ?? "unknown", m.sender_description ?? null, m.sender_timezone ?? null, m.sender_origin, m.external_sender, formatAgentFormerSender(m.sender_no_current_handle, m.sender_type));
}

/**
 * The description formatSenderHandleText prints after `@name — `, for the new
 * writing's `about` frame: null when today's writing prints none (no
 * description, or an outside sender's origin label stands in its place).
 * `who` is the sender as the message line names it; it is a handle only for a
 * Raft account (isRaftFrameHandle). A sender the Server marks as not a live
 * account (`former`) has none: its description is about an account that is
 * gone, and there is no handle for it to stand under.
 */
export function agentSenderAbout(name: string, description?: string | null, origin?: unknown, externalSender?: unknown, former?: AgentFormerSender | null): { who: string; description: string } | null {
  if (former && !parseAgentExternalSender(externalSender)) return null;
  if (!description || formatAgentSenderOriginLabel(origin) !== null) return null;
  return { who: formatAgentSenderRef(name, parseAgentExternalSender(externalSender)), description };
}

/**
 * The task frames of a message: every `source_tasks` entry (task v2), else
 * the pre-v2 single task. `target` is the message's own; a task's ref is on
 * the board of that conversation.
 */
export function agentMessageTaskFrames(
  target: string,
  sourceTasks: readonly AgentMessageSourceTaskLike[] | null | undefined,
  single: { status?: string | null; number?: number | null; assigneeId?: string | null; assigneeName?: string | null; assigneeNoCurrentHandle?: boolean | null; assigneeOriginal?: string },
): RaftTaskFrameInput[] {
  // The wire is untyped JSON: a target that is not a string names no board.
  const board = typeof target === "string" ? taskRefConversationTarget(target) ?? target : null;
  const refOf = (number: unknown) => (board !== null && typeof number === "number" ? formatAgentTaskRef(board, number) : null);
  if (sourceTasks?.length) {
    return sourceTasks.map((task) => raftTaskFrameInput({ ref: refOf(task.number), number: task.number, status: task.status, assigneeId: task.assignee_id, assigneeName: task.assignee_name, assigneeNoCurrentHandle: task.assignee_no_current_handle }));
  }
  if (!single.status) return [];
  return [raftTaskFrameInput({ ref: refOf(single.number), number: single.number, status: single.status, assigneeId: single.assigneeId, assigneeName: single.assigneeName, assigneeNoCurrentHandle: single.assigneeNoCurrentHandle, assigneeOriginal: single.assigneeOriginal })];
}

/** A card message's header fields as slots (formatAgentMessageCardHeaderFields): Raft's own values, already tested there. */
export function agentMessageCardHeaderSlots(card: AgentMessageCardMarker | null | undefined): RaftMessageHeaderSlot[] {
  return formatAgentMessageCardHeaderFields(card).trim().split(/ (?=[a-z_]+=)/).filter(Boolean).map((field) => {
    const at = field.indexOf("=");
    return { key: field.slice(0, at), value: field.slice(at + 1), legal: true, whenIllegal: "keep" as const };
  });
}

/**
 * What a message's `edited=` / `deleted=` header fields are read from: when
 * its author last edited it and when it was deleted (ISO times), either wire
 * spelling. Absent, `null` or anything else: not edited, not deleted.
 */
export type AgentMessageChangeTimes = { editedAt?: unknown; deletedAt?: unknown; edited_at?: unknown; deleted_at?: unknown };

/** `2026-11-27 09:12:00Z` (the header's `time=` form); null when the value is not a time that parses. */
function messageChangeUtc(value: unknown): string | null {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? formatUtcTimestamp(value) : null;
}

/**
 * A message's `edited=` and `deleted=` header fields as slots, in the header's
 * UTC form (as a card's `updated=`): `edited=2026-11-27 09:12:00Z` once its
 * author edited it, `deleted=2026-11-27 09:13:00Z` once it was deleted (its
 * body is then the Server's placeholder sentence; `edited=` is left out, no
 * version of the text being shown). A time that does not parse prints no field.
 *
 * Every writer of a message header prints these, after `type=` and whatever
 * says who wrote it or that it is a card (`delegated_by=`, `posted_by=`,
 * `card=` with its `updated=`), before anything else.
 */
export function agentMessageChangeHeaderSlots(change: AgentMessageChangeTimes | null | undefined): RaftMessageHeaderSlot[] {
  const deleted = messageChangeUtc(change?.deleted_at ?? change?.deletedAt);
  if (deleted) return [{ key: "deleted", value: deleted, legal: true, whenIllegal: "omit" }];
  const edited = messageChangeUtc(change?.edited_at ?? change?.editedAt);
  return edited ? [{ key: "edited", value: edited, legal: true, whenIllegal: "omit" }] : [];
}

/** The same fields as header text: ` edited=2026-11-27 09:12:00Z`, ` deleted=…`, or nothing. */
export function formatAgentMessageChangeHeaderFields(change: AgentMessageChangeTimes | null | undefined): string {
  return agentMessageChangeHeaderSlots(change).map((slot) => ` ${slot.key}=${slot.value}`).join("");
}

/**
 * Where a message's sender is from, for an agent reader, when the sender is
 * not a non-guest member of the reader's server (the Server then withholds
 * their description): `guest` (a guest of the reader's server), or
 * `other_server` with that server's slug when the reader already sees the
 * server in a joint conversation, without one otherwise. Absent for every
 * other sender. The Agent API spells the slug `serverSlug`, the daemon
 * delivery `server_slug`.
 */
export type AgentSenderOrigin = { kind: "other_server"; serverSlug?: string } | { kind: "guest" };

/** The daemon delivery's spelling of AgentSenderOrigin (`AgentMessage.sender_origin`). */
export type AgentSenderOriginWire = { kind: "other_server"; server_slug?: string } | { kind: "guest" };


/** A wire `sender_origin` / `senderOrigin`, either slug spelling; null for anything else (a later kind included). */
export function parseAgentSenderOrigin(value: unknown): AgentSenderOrigin | null {
  if (!value || typeof value !== "object") return null;
  const wire = value as { kind?: unknown; serverSlug?: unknown; server_slug?: unknown };
  if (wire.kind === "guest") return { kind: "guest" };
  if (wire.kind !== "other_server") return null;
  const slug = wire.serverSlug ?? wire.server_slug;
  // A server slug's own charset (serverSlugValidation.ts). The slug lands on
  // the header line, so anything else is dropped, never folded.
  return typeof slug === "string" && validateServerSlugReferenceReason(slug) === null
    ? { kind: "other_server", serverSlug: slug }
    : { kind: "other_server" };
}

/**
 * What the header says after `@name — ` for an outside sender:
 * `from another server (/acme)`, `from another server`, or `guest`. Short and
 * Raft's own words, so it prints on every message (never elided like a
 * description).
 */
export function formatAgentSenderOriginLabel(origin: unknown): string | null {
  const parsed = parseAgentSenderOrigin(origin);
  if (!parsed) return null;
  if (parsed.kind === "guest") return "guest";
  return parsed.serverSlug ? `from another server (/${parsed.serverSlug})` : "from another server";
}

/**
 * RFC 082 §4.3 (Sage): a card message is marked in the header, Raft's
 * key=value line, never in the body the sender wrote: ` card=r1` on the
 * first version, ` card=r3 updated=2026-11-03 12:03:00Z` (the same UTC form as
 * `time=`) once it was replaced. Empty for every other message, so their
 * header keeps its bytes. Only Raft's own values reach the line: a revision
 * that is not a positive integer, or a time that does not parse, is left out.
 */
export function formatAgentMessageCardHeaderFields(card: AgentMessageCardMarker | null | undefined): string {
  if (!card || !Number.isSafeInteger(card.revision) || card.revision < 1) return "";
  const updated = card.revision > 1 && typeof card.updated_at === "string" && !Number.isNaN(Date.parse(card.updated_at))
    ? ` updated=${formatUtcTimestamp(card.updated_at)}`
    : "";
  return ` card=r${card.revision}${updated}`;
}

/**
 * RFC 082 §4.3: what the card itself says, under the body: Raft's own
 * `card:` line, then the markdown Raft generated from the card
 * (`message_card.text`), every line of it prefixed like a body's (the card is
 * its sender's text, so none of it starts a line). Left out when the body
 * already is that text (a fallback Raft derived from the card, not cut), and
 * for every other message.
 */
export function formatAgentMessageCardBlock(card: AgentMessageCardMarker | null | undefined, body: string | null | undefined): string {
  const text = typeof card?.text === "string" ? card.text : "";
  if (!text.trim() || text === body) return "";
  return `\ncard:\n${AGENT_BODY_CONTINUATION_PREFIX}${indentAgentBodyContinuationLines(text)}`;
}

/**
 * `\n  · view: an interactive view, shown on the web` under a message with a
 * generated view (messageUi.ts), in the writing from before the frames; `
 * (yours)` when the reader sent it. Raft's own words: nothing of the view
 * (its source least of all) is printed, and the line never starts at column
 * 0. Nothing for any other message.
 */
export function formatAgentMessageUiLine(ui: AgentMessageUiMarker | null | undefined): string {
  if (!ui || typeof ui !== "object") return "";
  return `\n  · view: an interactive view, shown on the web${ui.own === true ? " (yours)" : ""}`;
}

/** At most this many emoji are named on a message's reactions line; the rest are counted (`· +2 more`). */
export const AGENT_MESSAGE_REACTION_GROUPS_SHOWN = 3;
/** At most this many reactors are named per emoji on that line; the rest are counted (`+1`). */
export const AGENT_MESSAGE_REACTION_NAMES_SHOWN = 2;

/**
 * The line Raft prints under a message that has reactions, after everything
 * else the message prints (body, suffixes, card, task projection):
 *
 *   `  · reactions: ✅ tygg · 👍 3 (alice, Remy, +1) · +2 more`
 *
 * Its prefix is two spaces and `·`, never column 0, so a line-anchored reader
 * (`grep '^\['`) never takes it for a header; and never `  │ `, the body's
 * continuation prefix, so it can't be read as (or forged by) the message's
 * own text: every line a body or card adds starts with `  │ `, so no message
 * content can start a line with `  · ` (the same reason the inbox's `  ack:`
 * lines are safe). Every emoji and name is folded to one line.
 *
 * At most AGENT_MESSAGE_REACTION_GROUPS_SHOWN emoji, in the envelope's order
 * (first use). One reactor is named alone (`✅ tygg`); otherwise the count,
 * then up to AGENT_MESSAGE_REACTION_NAMES_SHOWN names and how many more
 * (`👍 3 (alice, Remy, +1)`, `👍 7` when the Server named nobody). Names are
 * handles without `@`, so copying the line pings nobody. Empty for a message
 * without reactions (an older Server sends none).
 */
export function formatAgentMessageReactionsLine(reactions: readonly AgentApiMessageReaction[] | null | undefined): string {
  if (!Array.isArray(reactions)) return "";
  const groups = reactions.flatMap((reaction) => {
    const group = formatAgentMessageReactionGroup(reaction);
    return group ? [group] : [];
  });
  if (groups.length === 0) return "";
  const shown = groups.slice(0, AGENT_MESSAGE_REACTION_GROUPS_SHOWN);
  const more = groups.length - shown.length;
  return `\n  · reactions: ${[...shown, ...(more > 0 ? [`+${more} more`] : [])].join(" · ")}`;
}

/**
 * An action card message's state, as the Server words it for the reader
 * (`raft action view` says the same): `state` in a word or two (`open`,
 * `answered`, `withdrawn`), `detail` who ended it or whom it waits on, and
 * `own` when the reader prepared the card.
 */
export interface AgentMessageActionCardStatus {
  state: string;
  detail?: string;
  own: boolean;
}

/**
 * `\n  · card: answered (@alice) · raft action view a1b2c3d4` under an action
 * card message: its state, and, for the reader's own card, the command that
 * shows it. Nothing for any other message.
 */
export function formatAgentMessageActionCardLine(
  status: AgentMessageActionCardStatus | null | undefined,
  messageId: string | null | undefined,
  style: RaftHintStyle = "cli",
): string {
  if (!status || typeof status !== "object" || typeof status.state !== "string" || !status.state.trim()) return "";
  const detail = typeof status.detail === "string" && status.detail.trim() ? ` (${foldAgentOneLineText(status.detail)})` : "";
  const view = status.own === true && messageId ? ` · ${formatHint(RAFT_HINTS.actionView(messageId.slice(0, 8)), style)}` : "";
  return `\n  · card: ${foldAgentOneLineText(status.state)}${detail}${view}`;
}

/** A reactor's name as Raft prints it: one line, no leading `@`. */
export function formatAgentReactorName(name: unknown): string {
  return typeof name === "string" ? foldAgentOneLineText(name).replace(/^@+/, "") : "";
}

/** A reactor in a message's reactions line: its handle without `@`, or `slack:"Cindy Z"` for someone who is not a Raft account. */
function formatAgentReactor(reactor: { name?: unknown; external_sender?: unknown } | null | undefined): string {
  const external = parseAgentExternalSender(reactor?.external_sender);
  return external ? formatAgentExternalSenderText(external) : formatAgentReactorName(reactor?.name);
}

function formatAgentMessageReactionGroup(reaction: AgentApiMessageReaction | null | undefined): string | null {
  if (!reaction || typeof reaction !== "object") return null;
  const emoji = typeof reaction.emoji === "string" ? foldAgentOneLineText(reaction.emoji) : "";
  const names = (Array.isArray(reaction.reactors) ? reaction.reactors : [])
    .map((reactor) => formatAgentReactor(reactor))
    .filter((name) => name.length > 0);
  const counted = typeof reaction.count === "number" && Number.isFinite(reaction.count) ? Math.floor(reaction.count) : 0;
  // `count` is the total; never print fewer than the names the Server sent.
  const count = Math.max(counted, names.length);
  if (!emoji || count < 1) return null;
  if (count === 1 && names.length > 0) return `${emoji} ${names[0]}`;
  const shown = names.slice(0, AGENT_MESSAGE_REACTION_NAMES_SHOWN);
  if (shown.length === 0) return `${emoji} ${count}`;
  const rest = count - shown.length;
  return `${emoji} ${count} (${[...shown, ...(rest > 0 ? [`+${rest}`] : [])].join(", ")})`;
}

export function formatAgentAttachmentSuffix(attachments: Array<{ id: string; filename: string }> | undefined, style: RaftHintStyle = "cli"): string {
  if (!attachments?.length) return "";
  // The tool form names the one attachment's id; with several, the id is the caller's pick.
  // An id is Raft's own value on Raft's own line: one holding a line break prints `?` (raftOneLineValue).
  const download = formatHint(RAFT_HINTS.attachmentView(style === "tool" && attachments.length === 1 ? raftOneLineValue(attachments[0]!.id) : undefined), style);
  // A filename is the uploader's free text on the header line: prefixed like a body.
  const list = attachments.map((a) => `${indentAgentBodyContinuationLines(a.filename)} (id:${raftOneLineValue(String(a.id))})`).join(", ");
  return ` [${attachments.length} attachment${attachments.length > 1 ? "s" : ""}: ${list} — use ${download} to download]`;
}

export function formatAgentTaskAssigneeSuffix(assigneeId?: string | null, assigneeName?: string | null, assigneeNoCurrentHandle?: boolean | null): string {
  if (!assigneeId) return "";
  // An assignee the Server marks as not a live account is named like one it could not name: the name is no one's handle now.
  return assigneeName && assigneeNoCurrentHandle !== true ? ` assignee=@${raftOneLineValue(assigneeName)}` : " assignee=unknown";
}

/**
 * ` [task #7 status=todo assignee=@x]`: today's writing of the one task a
 * pre-task-v2 message carries, after its body. `assignee` is the caller's
 * finished ` assignee=…` (formatAgentTaskAssigneeSuffix; the daemon's
 * `kind:id`). The number and the status are Raft's own values on Raft's own
 * line: one that holds a line break prints `?` (raftOneLineValue), so nothing
 * of it can start a line of its own.
 */
export function formatAgentTaskStatusSuffix(taskNumber: unknown, taskStatus: unknown, assignee: string): string {
  return ` [task #${raftOneLineValue(String(taskNumber))} status=${raftOneLineValue(String(taskStatus))}${assignee}]`;
}

/**
 * Edited-task suffix: `[task #7 edited by @who at <time>; the text above is
 * the original]`, then the task's current title and description. Without a
 * known editor, or with one the Server marks as not a live account
 * (`amended_by_no_current_handle`), `by …` is left out (a system edit reads `by system`); without
 * a time, `at …`. `neutralize`, when given, rewrites quoted
 * title/description/actor text so pasted refs cannot route attention (the CLI
 * passes its search-preview neutraliser); the actor handle is then `user:<name>`.
 * `original` says where the caller prints the original text: `above` (a
 * message line, the default) or `below` (a search result, whose text follows).
 */
export function formatAgentTaskCurrentProjection(
  projection: AgentMessageTaskCurrentProjectionLike | null | undefined,
  taskNumber?: number | null,
  neutralize?: (text: string) => string,
  original: "above" | "below" = "above",
): string {
  const neutralizeRefs = neutralize !== undefined;
  const renderPreviewText = neutralize ?? ((text: string) => text);
  if (!projection?.superseded) return "";
  const actorName = foldAgentOneLineText(projection.amendedByName ?? projection.amended_by_name ?? "");
  const actorType = projection.amendedByType ?? projection.amended_by_type ?? null;
  // The mark speaks of the name only: a system edit, which has none, still reads `by system`.
  const noCurrentHandle = projection.amendedByNoCurrentHandle === true || projection.amended_by_no_current_handle === true;
  const actor = actorName
    ? noCurrentHandle ? null : neutralizeRefs ? `user:${actorName}` : `@${actorName}`
    : actorType === "system" ? "system" : null;
  const amendedAt = projection.amendedAt ?? projection.amended_at ?? null;
  const lines = [
    `[${taskNumber ? `task #${raftOneLineValue(String(taskNumber))} ` : "task "}edited${actor ? ` by ${actor}` : ""}${amendedAt ? ` at ${raftOneLineValue(formatUtcTimestamp(amendedAt))}` : ""}; the text ${original} is the original]`,
    `Current title: ${indentAgentBodyContinuationLines(neutralizeRefs ? renderPreviewText(projection.title ?? "") : projection.title ?? "")}`,
  ];
  if (projection.description != null) {
    lines.push(`Current description: ${indentAgentBodyContinuationLines(neutralizeRefs ? renderPreviewText(projection.description) : projection.description)}`);
  }
  return `\n${lines.join("\n")}`;
}

/**
 * The payload printed with an app event: only one with fields. What an
 * external app's event carries is the Server's call (its payload is dropped
 * at ingress, artin 2026-11-08); an empty `{}` prints nothing.
 */
export function thirdPartyEventPayloadForAgent(event: { payload?: Record<string, unknown> | null }): Record<string, unknown> | null {
  const payload = event.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).length === 0) return null;
  return payload;
}

/**
 * A third-party event's id as an agent sees it, in `msg=` and in its
 * `agent-event:` target: the first 8 characters of the event's own id (a
 * uuid), never the app's `external_event_id`. Every path that renders an
 * event (live delivery, `message read`, hosted tools) uses this, so the same
 * event delivered twice carries the same id and the repeat-delivery rule can
 * match it.
 */
export function thirdPartyEventShortId(event: { id: string }): string {
  return event.id.slice(0, 8).toLowerCase();
}

/** A person's message a Worker did not answer in time, handed back to its parent (`worker_handed`). */
export interface WorkerHandedNote {
  worker: string;
  object: string;
  /** It was put into the Worker's running turn (steered), not only queued. */
  steered: boolean;
  /** The turn that read it had ended without an answer: the Worker was idle when it came back. */
  idle?: boolean;
  waitedMs: number;
  /** How long the Worker's turn had run, when known. */
  turnMs: number | null;
  /** What the Worker was doing (`running pnpm test`), when known. */
  doing: string | null;
}

/** `2m`, `12m`, `1h 5m`: a short duration for an agent, at least 1m. */
function shortMinutes(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Under a person's message a Worker did not answer in time.
 * One whose turn ended without an answer (`idle`): `  (w1 got this 2m ago and its turn ended without answering it, so it came back to you. …)`.
 * One it had not seen while its turn ran:
 * `  (w1 has not seen this yet: it waits for w1's current turn to end (2m so far; that turn has run 12m, now running pnpm test), so it came back to you. Answer it here yourself (one reply): w1 is told not to answer it, so no one else will; its own result still comes later. See w1: raft worker list "#eng:#7"; stop it: raft worker stop "#eng:#7")`;
 * one put into its turn: `w1 got this in its current turn 2m ago and has not answered (now running pnpm test), …`.
 */
export function formatWorkerHandedLine(note: WorkerHandedNote): string {
  // Each Worker line is one line of Raft's, whatever it is handed. What the Worker is doing is its own words
  // (the last line of its output): folded. Its id and the conversation are Raft's values: one that holds a
  // line break is `?` (raftOneLineValue), and the commands built from the conversation are left out.
  const worker = raftOneLineValue(note.worker);
  const doing = note.doing ? foldAgentOneLineText(String(note.doing)) : "";
  const now = doing ? `now ${doing}` : "";
  const head = note.idle
    ? `${worker} got this ${shortMinutes(note.waitedMs)} ago and its turn ended without answering it`
    : note.steered
    ? `${worker} got this in its current turn ${shortMinutes(note.waitedMs)} ago and has not answered${now ? ` (${now})` : ""}`
    : `${worker} has not seen this yet: it waits for ${worker}'s current turn to end (${shortMinutes(note.waitedMs)} so far${note.turnMs !== null ? `; that turn has run ${shortMinutes(note.turnMs)}` : ""}${now ? `, ${now}` : ""})`;
  const commands = raftHoldsLineBreak(note.object) ? "" : ` See ${worker}: ${formatHint(RAFT_HINTS.workerList(note.object))}; stop it: ${formatHint(RAFT_HINTS.workerStop(note.object))}`;
  return `  (${head}, so it came back to you. Answer it here yourself (one reply): ${worker} is told not to answer it, so no one else will; its own result still comes later.${commands})`;
}

/** Under a person's message a Worker took and ended without answering: `  (w1 ended without answering this: no one has, so answer it here if it needs a reply.)` */
export function formatWorkerUnansweredLine(note: { worker: string }): string {
  return `  (${raftOneLineValue(note.worker)} ended without answering this: no one has, so answer it here if it needs a reply.)`;
}

/** `2 minutes`, `1 minute`: the answer wait as the Worker is told it, at least 1 minute. */
function waitMinutes(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/**
 * What the Worker is told when a person's message it had went back to its parent:
 * `msg=p1a2b3c4 from @bob: Handed back to @tenny at 14:05Z because it went 2 minutes without a reply; @tenny answers it. Don't reply to it here unless @tenny hands it to you again.`
 * (`at` the hand-back's UTC time, `waitMs` the answer wait). A sender the
 * Server marks as not a live account (`former`) reads as that fixed word,
 * never `@name`.
 */
export function formatWorkerHandedToParentText(input: { messageId: string; sender: string | null; externalSender?: AgentExternalSender | null; former?: AgentFormerSender | null; parentHandle: string; at: Date; waitMs: number }): string {
  const parent = input.parentHandle.startsWith("@") ? input.parentHandle : `@${input.parentHandle}`;
  const at = `${input.at.toISOString().slice(11, 16)}Z`;
  return `msg=${input.messageId.slice(0, 8)}${input.sender || input.former ? ` from ${formatAgentSenderRef(input.sender ?? "", input.externalSender, input.former)}` : ""}: Handed back to ${parent} at ${at} because it went ${waitMinutes(input.waitMs)} without a reply; ${parent} answers it. Don't reply to it here unless ${parent} hands it to you again.`;
}

/**
 * One received-message line: header bracket + sender + content + suffixes.
 * `omitTaskReplyHint`: a task conversation read (`raft task read`) states the
 * reply command once instead of on every line.
 */
/**
 * Worker v1: the note a Worker left when it ended waiting on someone, under
 * the next whole message of its object the parent sees:
 * `  (w1 left a note when it ended at 10:12Z: Asked @alice …)`. Times shown to
 * agents end in Z (UTC).
 */
/**
 * Worker v1: under a message of the thread a task was asked in, while the task
 * is with a Worker (the thread stays the parent's):
 * `  (#eng:aaaa1111 is where #eng:#7 was asked; w1 has had #eng:#7 since 2026-11-25 09:40Z. Answer here yourself, or pass this message to w1: raft worker send "#eng:#7")`.
 */
export function formatWorkerSourceLine(source: { worker: string; task: string; since?: string }, thread: string): string {
  const date = source.since ? new Date(source.since) : null;
  const since = date && !Number.isNaN(date.getTime()) ? ` since ${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)}Z` : "";
  // The Worker's id and the task's ref are Raft's values: one that holds a line break is `?`, and the command built from the ref is left out.
  const worker = raftOneLineValue(source.worker);
  const task = raftOneLineValue(source.task);
  const pass = raftHoldsLineBreak(source.task) ? "." : `, or pass this message to ${worker}: ${formatHint(RAFT_HINTS.workerSend(source.task))}`;
  return `  (${thread} is where ${task} was asked; ${worker} has had ${task}${since}. Answer here yourself${pass})`;
}

/**
 * The ref of the task whose current text a message prints
 * (`task_current_projection`), on the board of the message's `target`: its
 * own task number, else the one task hanging under it. Null when neither
 * names it; the message then keeps today's writing (raftMessageCanBeFramed).
 */
export function agentTaskEditRef(target: string, taskNumber: unknown, sourceTasks?: readonly AgentMessageSourceTaskLike[] | null): string | null {
  const board = typeof target === "string" ? taskRefConversationTarget(target) ?? target : null;
  const number = typeof taskNumber === "number" ? taskNumber : sourceTasks?.length === 1 ? sourceTasks[0]!.number : null;
  return board !== null && typeof number === "number" ? formatAgentTaskRef(board, number) : null;
}

/**
 * What a message prints under its attached frames in the new writing, read
 * from the same fields and by the same rules as today's lines
 * (formatAgentMessageCardBlock, formatAgentMessageUiLine, formatAgentMessageActionCardLine,
 * formatAgentTaskCurrentProjection, formatWorkerNoteLine,
 * formatAgentMessageReactionsLine), for formatRaftUnderFrames. Every writer
 * of a message or a row goes through here, so each prints the same frames.
 * `taskEditRef`: agentTaskEditRef's, already tested by raftMessageCanBeFramed.
 */
export function agentMessageUnderFrames(input: {
  card?: AgentMessageCardMarker | null;
  /** The message's generated view: a `ui` frame, a header alone. */
  ui?: AgentMessageUiMarker | null;
  body?: string | null;
  actionCard?: AgentMessageActionCardStatus | null;
  messageId?: string | null;
  taskEdit?: AgentMessageTaskCurrentProjectionLike | null;
  taskEditRef?: string | null;
  note?: { worker: string; endedAt: string; text: string } | null;
  reactions?: readonly AgentApiMessageReaction[] | null;
  style?: RaftHintStyle;
}): string[] {
  const under: RaftUnderFramesInput = { style: input.style };
  const cardText = typeof input.card?.text === "string" ? input.card.text : "";
  if (cardText.trim() && cardText !== input.body) under.card = { text: cardText, revision: input.card?.revision };
  if (input.ui && typeof input.ui === "object") under.ui = { view: input.ui.view, shown: input.ui.shown, own: input.ui.own === true };
  const status = input.actionCard;
  if (status && typeof status === "object" && typeof status.state === "string" && status.state.trim()) {
    under.cardStatus = {
      state: foldAgentOneLineText(status.state),
      detail: typeof status.detail === "string" && status.detail.trim() ? status.detail : null,
      viewId: status.own === true && typeof input.messageId === "string" ? input.messageId.slice(0, 8) : null,
    };
  }
  const projection = input.taskEdit;
  if (projection?.superseded && input.taskEditRef) {
    const actorName = projection.amendedByName ?? projection.amended_by_name ?? "";
    const actorType = projection.amendedByType ?? projection.amended_by_type ?? null;
    // An editor the Server marks (a deleted agent, whose handle may be another agent's now; a retired person; one
    // with no name) is named by text that is no live account's handle: the frame prints no `editor=` for it. The mark
    // speaks of the name only: a system edit, which has none, still reads `editor_kind=system`.
    const noCurrentHandle = projection.amendedByNoCurrentHandle === true || projection.amended_by_no_current_handle === true;
    under.taskEdit = {
      ref: input.taskEditRef,
      revision: projection.revision,
      editor: actorName ? noCurrentHandle ? null : { kind: "handle", handle: `@${actorName}` } : actorType === "system" ? { kind: "system" } : null,
      time: projection.amendedAt ?? projection.amended_at ?? null,
      original: "above",
      title: projection.title ?? "",
      description: projection.description,
    };
  }
  if (input.note) under.note = input.note;
  if (Array.isArray(input.reactions)) {
    const groups = input.reactions.flatMap((reaction: AgentApiMessageReaction | null | undefined) => {
      if (!reaction || typeof reaction !== "object" || typeof reaction.emoji !== "string" || !foldAgentOneLineText(reaction.emoji)) return [];
      const reactors = Array.isArray(reaction.reactors) ? reaction.reactors : [];
      // The same count as today's line: the Server's total, never fewer than the reactors it named.
      const named = reactors.filter((reactor) => formatAgentReactor(reactor).length > 0).length;
      const counted = typeof reaction.count === "number" && Number.isFinite(reaction.count) ? Math.floor(reaction.count) : 0;
      const count = Math.max(counted, named);
      if (count < 1) return [];
      // Someone who is not a Raft account has no Raft name, and one the Server marks `no_current_handle` (a deleted
      // agent, a retired or nameless person) is named by text that is no live account's handle: counted, never listed.
      const names = reactors.flatMap((reactor) => (!parseAgentExternalSender(reactor?.external_sender) && reactor?.no_current_handle !== true && typeof reactor?.name === "string" ? [reactor.name.replace(/^@+/, "")] : []));
      return [{ emoji: reaction.emoji, count, names }];
    });
    if (groups.length > 0) under.reactions = { groups, groupsShown: AGENT_MESSAGE_REACTION_GROUPS_SHOWN, namesShown: AGENT_MESSAGE_REACTION_NAMES_SHOWN };
  }
  return formatRaftUnderFrames(under);
}

export function formatWorkerNoteLine(note: { worker: string; endedAt: string; text: string }): string {
  const date = new Date(note.endedAt);
  const clock = Number.isNaN(date.getTime()) ? "--:--" : `${date.toISOString().slice(11, 16)}Z`;
  return `  (${raftOneLineValue(note.worker)} left a note when it ended at ${clock}: ${foldAgentOneLineText(note.text)})`;
}

/**
 * Whether an event's `content` begins with `text`, the text its marks were
 * cut from, line for line, and ends there or goes on with a new line (the
 * lines Raft adds after a system app's summary). A later line of the content
 * may stand behind the body prefix, as an `inbox read` entry's does
 * (indentAgentEventContinuationLines). Marks are offsets of one string: an
 * event whose content was rewritten on its way (a note put before it, a link
 * rendered in it) is not printed from them.
 */
function agentEventContentBeginsWith(content: string, text: string): boolean {
  const [first = "", ...later] = text.split("\n");
  if (!content.startsWith(first)) return false;
  let at = first.length;
  for (const line of later) {
    if (content[at] !== "\n") return false;
    at += 1;
    if (content.startsWith(line, at) && (content.length === at + line.length || content[at + line.length] === "\n")) at += line.length;
    else if (content.startsWith(`${AGENT_BODY_CONTINUATION_PREFIX}${line}`, at)) at += AGENT_BODY_CONTINUATION_PREFIX.length + line.length;
    else return false;
  }
  return at === content.length || content[at] === "\n";
}

/** What an event's own last line of Raft's, and an `inbox read` page's last line for one event, say before the command that reads the event whole. */
export const AGENT_SYSTEM_APP_EVENT_FULL_DATA_LEAD = "Full data of this event: ";

/**
 * An event of one of Raft's own system apps in the frames writing, printed
 * from the marks the Server sent with it (`system_parts`), or null when the
 * event is printed as before them (formatAgentMessageLine's event branch, the
 * daemon's formatIncomingMessage):
 *
 *   [target=agent-event:8a095718 msg=8a095718 time=… type=third_party_app frames=1] @system.message-change-notices: System notification: @alice edited msg=a1b2c3d4 in #ops at ….
 *     ↳ To read it as it is now: raft message read --target "#ops" --around a1b2c3d4
 *
 * Raft's first line on the header line, each later line of Raft's own behind
 * `  ↳ `, each value someone else wrote as a `[raft value of=msg key=…]` frame
 * under them. The one printer of a framed event: live delivery, `raft
 * message check` and an `inbox read` page all print this string.
 *
 * Printed so only when all of these hold; otherwise null, never half:
 * - the envelope carries the `system_app` marker (only the Server sets it,
 *   from the event's row), and names the same app as its sender, key and
 *   name: an external App's event is never printed from parts;
 * - the parts are ones this build knows, and every later line of the text
 *   is a flagged line of Raft's (agentSystemAppEventPartsPrint);
 * - the event's `content` begins with the text the parts were cut from
 *   (agentEventContentBeginsWith);
 * - its header can say `frames=1` (an event id of eight hex characters).
 *
 * What the content holds after that text is not printed: the lines Raft adds
 * to a system app's event (`event_id:`, `payload_hash:`, `resource:`), nor is
 * the payload. The event's id is the header's `msg=`; the hash and the
 * resource are read with `raft message read --target agent-event:<id>`, which
 * prints the event from its content, whole (it prints no payload block for a
 * system app's event, and never did: the payload is printed only in the
 * writing from before the frames). The print's last line of Raft's own is
 * that command (`  ↳ Full data of this event: …`, the words an `inbox read`
 * page has always ended with), on every path: an `inbox read` page then
 * leaves out its own line that says the same.
 */
export function formatAgentSystemAppEventLine(m: AgentMessageLike, style: RaftHintStyle = "cli"): string | null {
  const event = m.third_party_event;
  if (!event || typeof event !== "object" || m.sender_type !== "third_party_app") return null;
  const print = agentSystemAppEventPartsPrint(m.system_parts, event);
  if (!print) return null;
  const app = event.system_app;
  if (event.client_id !== app || event.client_name !== app || typeof event.id !== "string") return null;
  if (typeof m.content !== "string" || !agentEventContentBeginsWith(m.content, print.text)) return null;
  const msgId = thirdPartyEventShortId(event);
  const time = m.timestamp ? formatUtcTimestamp(m.timestamp) : "-";
  const header = formatRaftMessageHeader(raftMessageHeaderLeadSlots({ target: `agent-event:${msgId}`, msg: msgId, time, type: "third_party_app" }), true);
  if (!header.framed) return null;
  // The last of Raft's lines, written here: where the event's data is (its payload, hash and resource). The address is the header's own
  // `target=`, which passed its type above (eight hex characters), in the command the shared hint builder writes.
  const fullData = `${AGENT_SYSTEM_APP_EVENT_FULL_DATA_LEAD}${formatHint(RAFT_HINTS.messageRead({ target: `agent-event:${msgId}` }), style)}`;
  if (raftLineTextIsUnsafe(fullData)) return null;
  const frames = formatRaftAttachedFrames({ values: [...header.values, ...print.values] });
  return `${header.header} @${app}: ${formatAgentSystemBody({ ...print, lines: [...print.lines, fullData] })}${frames.map((frame) => `\n${frame}`).join("")}`;
}

export function formatAgentMessageLine(m: AgentMessageLike, style: RaftHintStyle = "cli", options: { omitTaskReplyHint?: boolean; /** The writing: attached frames (default: RAFT_MESSAGE_FRAMES_WRITING). */ frames?: boolean } = {}): string {
  if (m.third_party_event) {
    // The frames writing: an event of one of Raft's own system apps that came with its marks is printed from them.
    const framedEvent = options.frames ?? RAFT_MESSAGE_FRAMES_WRITING ? formatAgentSystemAppEventLine(m, style) : null;
    if (framedEvent !== null) return framedEvent;
    const msgId = thirdPartyEventShortId(m.third_party_event);
    const time = m.timestamp ? formatUtcTimestamp(m.timestamp) : "-";
    const event = m.third_party_event;
    const content = m.content ?? "";
    // The Server builds the content: "Third-party <kind>: <summary>" (a system
    // app's adds its own `event_id:`/`payload_hash:`/`resource:` lines). It is
    // one body, as live delivery prints it (the daemon's formatIncomingMessage):
    // every line after the first stands behind `  │ `, in both writings. A
    // system app's summary holds text a member or an App wrote (a name, a
    // title, an excerpt), and no printer tells its lines from the Server's by
    // reading them, so none of them starts a line (columnZeroGuard.test.ts).
    const quotedContent = indentAgentEventContinuationLines(content, typeof event.system_app === "string" && event.system_app.length > 0);
    const payload = thirdPartyEventPayloadForAgent(event);
    // An app event keeps today's writing (its line names the app, which is no `about`): the header is only guarded.
    const eventHeader = formatRaftMessageHeader(raftMessageHeaderLeadSlots({ target: `agent-event:${msgId}`, msg: msgId, time, type: "third_party_app" }), false).header;
    return (`${eventHeader} ${indentAgentBodyContinuationLines(`@${event.client_id} — ${event.client_name}`)}: ${quotedContent}${payload ? `\npayload:\n${renderThirdPartyEventPayload({ payload, system_app: event.system_app })}` : ""}`);
  }
  const target = formatAgentMessageTarget(m);
  const msgId = m.message_id ? m.message_id.slice(0, 8) : "-";
  const time = m.timestamp ? formatUtcTimestamp(m.timestamp) : "-";
  // RFC 077: sent by an assistant as its owner (the sender); never hidden.
  // Raft voice calls: posted in the sender's name by its voice call; never hidden.
  // Every slot is tested as it is printed (formatRaftMessageHeader).
  const slots = [
    ...raftMessageHeaderLeadSlots({ target, msg: msgId, time, type: String(m.sender_type) }),
    ...raftDelegatedBySlot(m.delegated_by?.name, m.delegated_by?.no_current_handle),
    ...raftPostedBySlot(m.posted_by),
    ...agentMessageCardHeaderSlots(m.message_card),
    ...agentMessageChangeHeaderSlots(m),
  ];
  // A sender the Server marks as not a live account: the fixed word, and no `about` frame.
  const former = formatAgentFormerSender(m.sender_no_current_handle, m.sender_type);
  const about = agentSenderAbout(m.sender_name ?? "unknown", m.sender_description ?? null, m.sender_origin, m.external_sender, former);
  const wanted = options.frames ?? RAFT_MESSAGE_FRAMES_WRITING;
  // Only the new writing reads the tasks as frames: today's prints them as it always has.
  const tasks = wanted ? agentMessageTaskFrames(target, m.source_tasks, { status: m.task_status, number: m.task_number, assigneeId: m.task_assignee_id, assigneeName: m.task_assignee_name, assigneeNoCurrentHandle: m.task_assignee_no_current_handle }) : [];
  // The edited task whose current text is printed under the message, when there is one (new writing only).
  const taskEdit = wanted && m.task_current_projection?.superseded ? { ref: agentTaskEditRef(target, m.task_number, m.source_tasks) } : null;
  // A description that has no handle to stand under, or a task (or an edited task) with no canonical ref, keeps the whole message in today's writing.
  const header = formatRaftMessageHeader(slots, wanted && raftMessageCanBeFramed({ about, tasks, taskEdit }));
  // A system message whose quoted values the Server marked (system_parts): Raft's sentence here, the values as frames under it.
  // Only in the new writing, and only when every part is one this build knows; else the whole stored string, as before.
  const system = header.framed ? agentSystemPartsPrint(m.system_parts, m.sender_type) : null;
  const content = system ? formatAgentSystemBody(system) : indentAgentBodyContinuationLines(m.content ?? "");
  // Raft's own Worker lines, last under the message in both writings.
  const workerLines = `${m.worker_source ? `\n${formatWorkerSourceLine(m.worker_source, raftOneLineValue(target))}` : ""}${m.worker_handed ? `\n${formatWorkerHandedLine(m.worker_handed)}` : ""}${m.worker_unanswered ? `\n${formatWorkerUnansweredLine(m.worker_unanswered)}` : ""}`;
  const under = header.framed
    // The new writing: the card's text and state, the edited task's current text, the Worker's note and the reactions are frames too.
    // The non-member notice comes after every frame: View Context ends a message at a `[Raft …]` line, so no frame may follow it.
    ? `${agentMessageUnderFrames({ card: m.message_card, ui: m.message_ui, body: m.content, actionCard: m.action_card, messageId: m.message_id, taskEdit: m.task_current_projection, taskEditRef: taskEdit?.ref, note: m.worker_note, reactions: m.reactions, style }).map((frame) => `\n${frame}`).join("")}${formatAgentReplyAffordanceSuffix(m)}${workerLines}`
    : `${formatAgentReplyAffordanceSuffix(m)}${formatAgentMessageCardBlock(m.message_card, m.content)}${formatAgentMessageUiLine(m.message_ui)}${formatAgentTaskCurrentProjection(m.task_current_projection)}${formatAgentMessageActionCardLine(m.action_card, m.message_id, style)}${formatAgentMessageReactionsLine(m.reactions)}${m.worker_note ? `\n${formatWorkerNoteLine(m.worker_note)}` : ""}${workerLines}`;
  let line: string;
  if (header.framed) {
    // The new writing: nothing of Raft's after the body on its line; the description, attachments, tasks and reply command are frames under it.
    const frames = formatRaftAttachedFrames({
      values: [...header.values, ...(system?.values ?? [])],
      about,
      attachments: m.attachments,
      tasks,
      replyRef: options.omitTaskReplyHint ? null : formatAgentMessageTaskRef(m),
      style,
    });
    const sender = formatSenderHandleText(m.sender_name ?? "unknown", null, m.sender_timezone ?? null, m.sender_origin, m.external_sender, former);
    line = `${header.header} ${sender}: ${content}${frames.map((frame) => `\n${frame}`).join("")}${under}`;
  } else {
    const attachSuffix = formatAgentAttachmentSuffix(m.attachments, style);
    // Task v2 (source_tasks present): the list of every task hanging under the
    // message replaces the pre-v2 single-task bracket, which is otherwise kept
    // byte-for-byte.
    const taskSuffix = m.source_tasks?.length
      ? formatAgentSourceTasksSuffix(m.source_tasks, target)
      : m.task_status
        ? formatAgentTaskStatusSuffix(m.task_number, m.task_status, formatAgentTaskAssigneeSuffix(m.task_assignee_id, m.task_assignee_name, m.task_assignee_no_current_handle))
        : "";
    const taskReplySuffix = options.omitTaskReplyHint ? "" : formatAgentTaskReplySuffix(m, style);
    line = `${header.header} ${formatAgentSenderHandle(m)}: ${content}${attachSuffix}${taskSuffix}${taskReplySuffix}${under}`;
  }
  // A target that holds a line break is not named on Raft's own lines either.
  const skippedLine = formatCatchupSkippedEarlierLine(m.catchup_skipped_earlier, raftOneLineValue(target), style);
  return skippedLine ? `${skippedLine}\n${line}` : line;
}

/**
 * ` posted_by=<kind>` when something other than the sender wrote a message
 * posted in its name (`voice_call`: a Raft voice call, i.e. the voice model
 * steered by the caller). Only a bare lowercase kind is printed, so the field
 * can never forge more of the header.
 */
export function formatAgentPostedByHeaderField(postedBy: string | null | undefined): string {
  return postedBy && /^[a-z][a-z_]*$/.test(postedBy) ? ` posted_by=${postedBy}` : "";
}

/** Batch of received-message lines (`raft message check` output). */
export function formatAgentMessages(messages: AgentMessageLike[], style: RaftHintStyle = "cli", frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (messages.length === 0) return "No new inbox messages.";
  return messages.map((m) => formatAgentMessageLine(m, style, { frames })).join("\n");
}

/**
 * `message check` hands over a bounded batch, oldest first per conversation;
 * the server reports how many conversations still have unread after it.
 */
export function formatAgentInboxHint(hint: { unread_conversations: number }, style: RaftHintStyle = "cli"): string {
  const n = hint.unread_conversations;
  return `Still unread: ${n} ${n === 1 ? "conversation" : "conversations"}. Run \`${formatHint(RAFT_HINTS.inboxList(), style)}\` to list them.`;
}
