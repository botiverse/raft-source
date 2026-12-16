// A read page as the agent is shown it, and the size budget that keeps it
// whole in the agent's runtime (AGENT_READ_PAGE_MAX_BYTES / _LINES).
//
// Runtimes cut a large tool output (Claude Code: past 30,000 chars it saves
// the output to a file and the model sees a 2 KB preview), yet every row a
// read returns used to count as seen: by the Server's read position, by the
// Computer's ledger and by the CLI's. The Server now measures each row in the
// form `raft message read` prints it (formatAgentHistoryMessageLine, moved
// here from the CLI for that) and returns only what fits, so the rows it
// returns, the rows the CLI prints and the rows the model is shown are the
// same rows.

import { AGENT_READ_PAGE_MAX_BYTES, AGENT_READ_PAGE_MAX_LINES, type AgentReadPageCut } from "./agentApiContract";
import type { AgentApiMessageReaction } from "./agentApiMessageContract";
import {
  agentMessageTaskFrames,
  agentMessageUnderFrames,
  agentSenderAbout,
  formatAgentFormerSender,
  agentTaskEditRef,
  formatAgentAttachmentSuffix,
  formatAgentMessageCardBlock,
  formatAgentMessageUiLine,
  formatAgentMessageCardHeaderFields,
  formatAgentMessageChangeHeaderFields,
  formatAgentMessageReactionsLine,
  formatAgentSourceTasksSuffix,
  formatAgentTaskAssigneeSuffix,
  formatAgentTaskStatusSuffix,
  formatAgentTaskCurrentProjection,
  formatSenderHandleText,
  formatAgentSystemBody,
  indentAgentBodyContinuationLines,
  AGENT_BODY_CONTINUATION_PREFIX,
  type AgentMessageSourceTaskLike,
  type AgentMessageTaskCurrentProjectionLike,
} from "./agentMessageText";
import { RAFT_MESSAGE_FRAMES_WRITING } from "./agentText/attachedFrames";
import { formatRaftAttachedFrames, formatRaftRowHeader, raftMessageCanBeFramed, raftRowHeaderValue } from "./agentText/attachedFramesWrite";
import { agentSystemPartsPrint } from "./agentText/systemParts";
import { parseAgentTaskRef } from "./agentText/taskRef";
import { THREAD_TARGET_SUFFIX_RE } from "./dmPeerRef";
import type { AgentMessageCardMarker } from "./messageCard";
import type { AgentMessageUiMarker } from "./messageUi";
import { formatUtcTimestamp } from "./utcTimestamp";

/** One row of a history read (the history envelope, either spelling). */
export interface AgentHistoryMessageLike {
  seq?: number;
  id?: string;
  message_id?: string;
  createdAt?: string;
  timestamp?: string;
  senderType?: string;
  sender_type?: string;
  senderName?: string;
  sender_name?: string;
  senderDescription?: string | null;
  sender_description?: string | null;
  /** Where an outside sender is from (shared AgentSenderOrigin); printed where the description would be. */
  senderOrigin?: unknown;
  sender_origin?: unknown;
  /** The author is not a Raft account (shared AgentExternalSender); printed `slack:"Cindy Z"` in place of `@name`. */
  external_sender?: unknown;
  content?: string;
  attachments?: Array<{ id: string; filename: string }>;
  taskStatus?: string | null;
  taskNumber?: number | null;
  taskAssigneeType?: string | null;
  taskAssigneeId?: string | null;
  taskAssigneeName?: string | null;
  task_assignee_name?: string | null;
  /** `true`: the Server says the sender's name is not a live account's own name: never written as a handle (formatAgentFormerSender). */
  senderNoCurrentHandle?: boolean;
  sender_no_current_handle?: boolean;
  /** `true`: the Server says the assignee's name is not a live account's own name: never written as a handle. */
  taskAssigneeNoCurrentHandle?: boolean;
  task_assignee_no_current_handle?: boolean;
  taskCurrentProjection?: AgentMessageTaskCurrentProjectionLike | null;
  threadId?: string | null;
  replyCount?: number | null;
  /** RFC 082: a card message (`card=r<revision>` in the header; `content` is its fallback; the card's own text under it). */
  message_card?: AgentMessageCardMarker | null;
  /** #proj-chat:#74: the message carries a generated view (a `[raft ui …]` frame under the row; never its source). */
  message_ui?: AgentMessageUiMarker | null;
  /** When the author last edited the message (ISO), either spelling; `edited=<UTC>` in the header. */
  editedAt?: string | null;
  edited_at?: string | null;
  /** When the message was deleted (ISO), either spelling; `deleted=<UTC>` in the header, and `content` is the Server's placeholder sentence. */
  deletedAt?: string | null;
  deleted_at?: string | null;
  /** The message's reactions, one entry per emoji; printed under it (formatAgentMessageReactionsLine). */
  reactions?: AgentApiMessageReaction[] | null;
  /** A system message's text cut into Raft's segments and its quoted values (agentText/systemParts.ts); `content` is still the whole string. */
  system_parts?: unknown;
  /** The Server cut this row's body to fit the page (cutAgentReadBody): it is not counted as seen. */
  body_cut?: boolean;
  /** With `body_cut`: the UTF-8 byte offset the cut stopped at, the `--from` that reads the rest. */
  body_next?: number;
  [key: string]: unknown;
}

// Match the server's `parseChannelRef`: only the LAST colon can introduce a
// thread suffix, and that suffix is the root message's short id (8 hex) or its
// full id. Parent channel/DM names may themselves contain colons, so `[^:]+`
// is incorrect.
export function isAgentThreadTargetRef(channel: string): boolean {
  const prefixLength = channel.startsWith("#")
    ? 1
    : /^dm:@/i.test(channel) ? 4 : /^lounge:@/i.test(channel) ? "lounge:@".length : -1;
  if (prefixLength < 0) return false;
  const thread = THREAD_TARGET_SUFFIX_RE.exec(channel.slice(prefixLength));
  return thread !== null && thread.index > 0;
}

function buildReplyTarget(channel: string, messageId: string | undefined): string | null {
  if (!messageId) return null;
  if (isAgentThreadTargetRef(channel)) return null;
  // Task v2: a task's conversation has no threads; its messages are replied to with `raft task reply`.
  if (parseAgentTaskRef(channel)) return null;
  // One app event has no thread to reply in.
  if (channel.startsWith("agent-event:")) return null;
  return `${channel}:${messageId.slice(0, 8)}`;
}

/**
 * One numbered row of a read window (`[1/5 seq=… msg=… …] @sender: body`), as
 * `raft message read` prints it.
 *
 * `frames` (default: the writers' switch, RAFT_MESSAGE_FRAMES_WRITING): the
 * sender's description, the attachments and the tasks are attached frames
 * under the row, through the same writer and slot checks as a message's
 * (formatRaftAttachedFrames), and the row's header says `frames=1`, last. A
 * row that cannot be printed so (a description whose sender is not a handle,
 * a task with no canonical ref: raftMessageCanBeFramed) keeps today's writing
 * whole, without the marker. The body's lines keep their prefix either way.
 */
export function formatAgentHistoryMessageLine(channel: string, m: AgentHistoryMessageLike, index: number, total: number, options: { frames?: boolean } = {}): string {
  const senderName = m.senderName ?? m.sender_name ?? "unknown";
  const senderDescription = m.senderDescription ?? m.sender_description ?? null;
  const messageId = m.id ?? m.message_id ?? "-";
  const createdAt = m.createdAt ?? m.timestamp ?? null;
  const senderType = m.senderType ?? m.sender_type ?? null;
  const headerParts = [
    `${index + 1}/${total}`,
    `seq=${raftRowHeaderValue(String(m.seq ?? "-"))}`,
    `msg=${raftRowHeaderValue(String(messageId))}`,
    // A timestamp that does not parse is printed as it came: guarded like the other values.
    `time=${createdAt ? raftRowHeaderValue(formatUtcTimestamp(createdAt)) : "-"}`,
  ];
  if (senderType) headerParts.push(`type=${raftRowHeaderValue(String(senderType))}`);
  // RFC 082: a card message is marked here, never in the body (`card=r3 updated=…` once replaced).
  const cardFields = formatAgentMessageCardHeaderFields(m.message_card).trim();
  if (cardFields) headerParts.push(cardFields);
  // `edited=<UTC>` once the author edited it, `deleted=<UTC>` once it was deleted (the body is then the Server's placeholder).
  const changeFields = formatAgentMessageChangeHeaderFields(m).trim();
  if (changeFields) headerParts.push(changeFields);
  // No `threadId=`: the thread channel's own id is a second address for the
  // same thread, and agents replied to it instead of `replyTarget` (the root
  // message's short id), which the daemon then recorded as a different target
  // (2026-10-14). `replyTarget` is the one address to use.
  if ((m.replyCount ?? 0) > 0) headerParts.push(`replyCount=${raftRowHeaderValue(String(m.replyCount))}`);
  const replyTarget = buildReplyTarget(channel, messageId);
  if (replyTarget) headerParts.push(`replyTarget=${raftRowHeaderValue(replyTarget)}`);

  const assigneeName = m.taskAssigneeName ?? m.task_assignee_name ?? null;
  // Task v2 (source_tasks present): every task hanging under the message, by ref.
  const sourceTasks = Array.isArray(m.source_tasks) ? m.source_tasks as AgentMessageSourceTaskLike[] : null;
  const senderTimezone = typeof m.senderTimezone === "string" ? m.senderTimezone : typeof m.sender_timezone === "string" ? m.sender_timezone : null;
  const senderOrigin = m.senderOrigin ?? m.sender_origin;
  // RFC 082 §4.3: what the card says, under the body (`card:`, then its markdown).
  const under = `${formatAgentMessageCardBlock(m.message_card, m.content)}${formatAgentMessageUiLine(m.message_ui)}${formatAgentTaskCurrentProjection(m.taskCurrentProjection)}${formatAgentMessageReactionsLine(m.reactions)}`;
  // A sender the Server marks as not a live account: the fixed word, and no `about` frame.
  const former = formatAgentFormerSender(m.senderNoCurrentHandle === true || m.sender_no_current_handle === true, senderType);
  const about = agentSenderAbout(senderName, senderDescription, senderOrigin, m.external_sender, former);
  const wanted = options.frames ?? RAFT_MESSAGE_FRAMES_WRITING;
  // Only the new writing reads the tasks as frames: today's prints them as it always has.
  const tasks = wanted ? agentMessageTaskFrames(channel, sourceTasks, { status: m.taskStatus, number: m.taskNumber, assigneeId: m.taskAssigneeId, assigneeName, assigneeNoCurrentHandle: m.taskAssigneeNoCurrentHandle === true || m.task_assignee_no_current_handle === true }) : [];
  // The edited task whose current text is printed under the row, when there is one (new writing only).
  const taskEdit = wanted && m.taskCurrentProjection?.superseded ? { ref: agentTaskEditRef(channel, m.taskNumber, sourceTasks) } : null;
  const header = formatRaftRowHeader(headerParts, wanted && raftMessageCanBeFramed({ about, tasks, taskEdit }));
  // A system message whose quoted values the Server marked (system_parts): Raft's sentence, the values as frames under the row (new writing only).
  // A row whose body the Server cut carries none.
  const system = header.framed ? agentSystemPartsPrint(m.system_parts, senderType) : null;
  const content = system ? formatAgentSystemBody(system) : indentAgentBodyContinuationLines(m.content ?? "");
  if (header.framed) {
    // The new writing: nothing of Raft's after the body on its line; the description, attachments and tasks are frames under the row,
    // then the card's text, the edited task's current text and the reactions, as under a message (agentMessageUnderFrames).
    const frames = [
      ...formatRaftAttachedFrames({ values: system?.values, about, attachments: m.attachments, tasks }),
      ...agentMessageUnderFrames({ card: m.message_card, ui: m.message_ui, body: m.content, taskEdit: m.taskCurrentProjection, taskEditRef: taskEdit?.ref, reactions: m.reactions }),
    ];
    const sender = formatSenderHandleText(senderName, null, senderTimezone, senderOrigin, m.external_sender, former);
    return `${header.header} ${sender}: ${content}${frames.map((frame) => `\n${frame}`).join("")}`;
  }
  const attachSuffix = formatAgentAttachmentSuffix(m.attachments);
  const taskSuffix = sourceTasks?.length
    ? formatAgentSourceTasksSuffix(sourceTasks, channel)
    : m.taskStatus
      ? formatAgentTaskStatusSuffix(m.taskNumber, m.taskStatus, formatAgentTaskAssigneeSuffix(m.taskAssigneeId, assigneeName, m.taskAssigneeNoCurrentHandle === true || m.task_assignee_no_current_handle === true))
      : "";
  const handle = formatSenderHandleText(senderName, senderDescription, senderTimezone, senderOrigin, m.external_sender, former);
  return `${header.header} ${handle}: ${content}${attachSuffix}${taskSuffix}${under}`;
}

/** What a page may hold; the history page's by default. */
export interface AgentReadPageBudget {
  maxBytes: number;
  maxLines: number;
}

export const AGENT_READ_PAGE_BUDGET: AgentReadPageBudget = { maxBytes: AGENT_READ_PAGE_MAX_BYTES, maxLines: AGENT_READ_PAGE_MAX_LINES };

/** A printed row's size: UTF-8 bytes (with its line break) and lines. A row not printed (`--unread` leaves out the agent's own) is `{ 0, 0 }`. */
export interface AgentReadRowSize {
  bytes: number;
  lines: number;
}

const utf8 = new TextEncoder();

export function agentReadTextSize(text: string): AgentReadRowSize {
  let lines = 1;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) lines += 1;
  return { bytes: utf8.encode(text).length + 1, lines };
}

/** Which rows a page keeps when they do not all fit: the newest (a latest or `--before` page), the oldest (`--after`, `--unread`, inbox), or those around the anchor. */
export type AgentReadPageKeep =
  | { kind: "newest" }
  | { kind: "oldest" }
  | { kind: "around"; anchorIndex: number };

export interface AgentReadPageFit {
  /** The kept rows are `[start, end)` of the given ones. */
  start: number;
  end: number;
  /** The side(s) rows were cut from; null when every row fit. */
  cut: AgentReadPageCut | null;
  /**
   * The index of the one printed row the page holds when that row alone is
   * over the budget: its body is to be cut (cutAgentReadBody). Null otherwise.
   */
  overBudgetIndex: number | null;
}

/**
 * The rows of a page that fit `budget`, always at least one printed row
 * (rows of size zero, never printed, ride along free). Rows are oldest
 * first; the kept rows are contiguous, so a continuation from either end
 * misses nothing.
 */
export function fitAgentReadPage(
  sizes: readonly AgentReadRowSize[],
  keep: AgentReadPageKeep,
  budget: AgentReadPageBudget = AGENT_READ_PAGE_BUDGET,
): AgentReadPageFit {
  const count = sizes.length;
  if (count === 0) return { start: 0, end: 0, cut: null, overBudgetIndex: null };
  let bytes = 0;
  let lines = 0;
  let printed = 0;
  const take = (index: number): boolean => {
    const size = sizes[index]!;
    if (size.bytes === 0 && size.lines === 0) return true;
    if (printed > 0 && (bytes + size.bytes > budget.maxBytes || lines + size.lines > budget.maxLines)) return false;
    bytes += size.bytes;
    lines += size.lines;
    printed += 1;
    return true;
  };
  let start: number;
  let end: number;
  if (keep.kind === "newest") {
    end = count;
    start = count;
    while (start > 0 && take(start - 1)) start -= 1;
  } else if (keep.kind === "oldest") {
    start = 0;
    end = 0;
    while (end < count && take(end)) end += 1;
  } else {
    const anchor = Math.min(Math.max(keep.anchorIndex, 0), count - 1);
    take(anchor);
    start = anchor;
    end = anchor + 1;
    // Alternate older and newer, so the anchor stays in the middle until one side runs out or stops fitting.
    let olderOpen = start > 0;
    let newerOpen = end < count;
    while (olderOpen || newerOpen) {
      if (olderOpen) {
        if (take(start - 1)) start -= 1;
        else olderOpen = false;
        if (start === 0) olderOpen = false;
      }
      if (newerOpen) {
        if (take(end)) end += 1;
        else newerOpen = false;
        if (end === count) newerOpen = false;
      }
    }
  }
  const cutOlder = start > 0;
  const cutNewer = end < count;
  const cut: AgentReadPageCut | null = cutOlder && cutNewer ? "both" : cutOlder ? "older" : cutNewer ? "newer" : null;
  let overBudgetIndex: number | null = null;
  if (printed === 1 && (bytes > budget.maxBytes || lines > budget.maxLines)) {
    for (let index = start; index < end; index += 1) {
      const size = sizes[index]!;
      if (size.bytes > 0 || size.lines > 0) overBudgetIndex = index;
    }
  }
  return { start, end, cut, overBudgetIndex };
}

/** Whether a page's one printed row is a body the page cut (`body_cut`): reading the same page again prints it again. */
export function onlyBodyCut(rows: readonly { body_cut?: unknown }[]): boolean {
  return rows.length === 1 && rows[0]!.body_cut === true;
}

/** `read the rest to mark it read: raft message resolve <id> --from <n>`, for a row whose body a page cut (`body_next`: where the cut stopped). */
export function formatAgentReadWholeCommand(row: { id?: unknown; message_id?: unknown; body_next?: unknown }): string {
  const id = typeof row.message_id === "string" ? row.message_id : typeof row.id === "string" ? row.id : "<id>";
  const from = typeof row.body_next === "number" && Number.isInteger(row.body_next) && row.body_next > 0 ? row.body_next : 0;
  return `read the rest to mark it read: ${formatAgentReadRestCommand(id, from)}`;
}

/** `16 KB`: a byte budget as the read's continuation line names it. */
export function formatAgentReadPageBytes(maxBytes: number): string {
  return `${Math.round(maxBytes / 1000)} KB`;
}

/** `Page cut at 16 KB.`: the reason a continuation line gives when the size budget, not the row limit, ended the page. */
export function formatAgentReadPageCutReason(maxBytes: number = AGENT_READ_PAGE_MAX_BYTES): string {
  return `Page cut at ${formatAgentReadPageBytes(maxBytes)}.`;
}

/** What each line after a body's first costs when printed (indentAgentBodyContinuationLines). */
const BODY_LINE_PREFIX_BYTES = utf8.encode(AGENT_BODY_CONTINUATION_PREFIX).length;

/**
 * Where a part of `content` from `start` (a char index) ends when it may
 * take `roomBytes` UTF-8 bytes and `roomLines` lines printed: every line
 * break also costs the continuation prefix of the line it starts. Never
 * inside a character; at least one character when any is left.
 */
function bodyPartEnd(content: string, start: number, roomBytes: number, roomLines: number): number {
  let used = 0;
  let lines = 1;
  let end = start;
  for (const char of content.slice(start)) {
    const breaks = char === "\n";
    const size = utf8.encode(char).length + (breaks ? BODY_LINE_PREFIX_BYTES : 0);
    if (end > start && (used + size > roomBytes || (breaks && lines + 1 > roomLines))) break;
    used += size;
    if (breaks) lines += 1;
    end += char.length;
  }
  return end;
}

/** A part's end moved back to its last line break when one is in its last fifth (and the body goes on). */
function atLineEnd(content: string, start: number, end: number): { keptEnd: number; nextStart: number } {
  if (end >= content.length) return { keptEnd: end, nextStart: end };
  const lastBreak = content.lastIndexOf("\n", end - 1);
  if (lastBreak > start && lastBreak - start >= (end - start) * 0.8) return { keptEnd: lastBreak, nextStart: lastBreak + 1 };
  return { keptEnd: end, nextStart: end };
}

/**
 * A body cut to fit `room` UTF-8 bytes and `roomLines` lines as printed
 * (continuation prefixes and its note included), at a line end when one is
 * near, never inside a character. The one-line note says how much was shown
 * and names the read that goes on where the cut stopped (`--from`, the byte
 * offset `nextByte`, which pageAgentReadBody reads from): reading to the end
 * is what marks the message read.
 */
export function cutAgentReadBody(
  content: string,
  input: { messageId: string; room: number; roomLines: number; budget?: AgentReadPageBudget },
): { text: string; nextByte: number } {
  const budget = input.budget ?? AGENT_READ_PAGE_BUDGET;
  const total = utf8.encode(content).length;
  const note = (shown: number, from: number) =>
    `[Message cut at ${formatAgentReadPageBytes(budget.maxBytes)}: ${shown.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} bytes shown. Read the rest to mark it read: ${formatAgentReadRestCommand(input.messageId, from)}]`;
  // The note's own printed size (its line break and prefix), with the largest numbers it can print.
  const noteBytes = utf8.encode(note(total, total)).length + 1 + BODY_LINE_PREFIX_BYTES;
  const end = bodyPartEnd(content, 0, Math.max(0, input.room - noteBytes), Math.max(1, input.roomLines - 1));
  const { keptEnd, nextStart } = atLineEnd(content, 0, end);
  const kept = content.slice(0, keptEnd).trimEnd();
  const nextByte = utf8.encode(content.slice(0, nextStart)).length;
  return { text: `${kept}\n${note(utf8.encode(kept).length, nextByte)}`, nextByte };
}

/** `raft message resolve <id> --from <n>`: the rest of a message from a byte offset a cut or a page gave. */
export function formatAgentReadRestCommand(messageId: string, from: number): string {
  return `raft message resolve ${messageId} --from ${from}`;
}

/** One page of a message body (`raft message resolve --from`): the text, and where the next page starts (UTF-8 bytes; null at the end). */
export interface AgentReadBodyPage {
  text: string;
  nextByte: number | null;
  totalBytes: number;
}

/**
 * The page of `content` from `fromByte` (a UTF-8 byte offset: 0, or one a
 * page or a read page's cut gave; any place a character starts is accepted)
 * that fits `roomBytes` / `roomLines` printed, ending at a line end when one
 * is near. Null when `fromByte` is not where a character of it starts.
 */
export function pageAgentReadBody(content: string, input: { fromByte: number; roomBytes: number; roomLines: number }): AgentReadBodyPage | null {
  const totalBytes = utf8.encode(content).length;
  if (input.fromByte < 0 || (input.fromByte > 0 && input.fromByte >= totalBytes)) return null;
  let start = 0;
  let at = 0;
  if (input.fromByte > 0) {
    for (const char of content) {
      if (at >= input.fromByte) break;
      at += utf8.encode(char).length;
      start += char.length;
    }
    if (at !== input.fromByte) return null;
  }
  const end = bodyPartEnd(content, start, input.roomBytes, input.roomLines);
  const { keptEnd, nextStart } = atLineEnd(content, start, end);
  const text = content.slice(start, keptEnd);
  const nextByte = nextStart >= content.length ? null : input.fromByte + utf8.encode(content.slice(start, nextStart)).length;
  return { text, nextByte, totalBytes };
}
