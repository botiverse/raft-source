import { formatCatchupSkippedEarlierLine, formatWorkerBroadcastLine, WORKER_BROADCAST_RESPONSE_HINT, formatWorkerHandedLine, formatWorkerNoteLine, formatWorkerSourceLine, formatWorkerUnansweredLine } from "@botiverse/raft-shared";
import { EXAMPLE_T, exampleMessage, exampleOpenTask, exampleOpenTasks, exampleRestartDriver, exampleStdinDriver, exampleThirdPartyEvent, exampleUnreadSummary } from "./axExampleFixtures";
import {
  agentInboxItemRowFromPendingTarget,
  ATTENTION_HINT_COPY_VERSION,
  ATTENTION_HINT_SCHEMA,
  formatAgentInboxDeltaHeader,
  formatAgentInboxItemRow,
  formatAgentInboxPeopleWaiting,
  groupAgentInboxRows,
  layoutAgentInboxRowGroups,
  formatAttentionHintLine,
  formatOpenCardHintLines,
  channelMuteAttentionHint,
  formatAgentSourceTasksSuffix,
  formatAgentTaskReplySuffix,
  formatAgentTaskStatusSuffix,
  formatAgentMessageTaskRef,
  agentMessageCardHeaderSlots,
  agentMessageChangeHeaderSlots,
  agentMessageTaskFrames,
  agentMessageUnderFrames,
  agentSenderAbout,
  agentSystemPartsPrint,
  formatAgentSystemAppEventLine,
  formatAgentSystemBody,
  formatAgentFormerSender,
  raftMessageCanBeFramed,
  formatRaftRowHeader,
  raftRowHeaderValue,
  raftHoldsLineBreak,
  raftOneLineValue,
  formatRaftAttachedFrames,
  formatRaftMessageHeader,
  raftMessageHeaderLeadSlots,
  RAFT_MESSAGE_FRAMES_WRITING,
  formatProducerFactLineageNote,
  formatHint,
  parseAgentTaskRef,
  RAFT_HINTS,
  formatAgentMessageCardBlock,
  formatAgentMessageUiLine,
  formatUtcTimestamp,
  formatProducerFactLineageBracket,
  formatSenderHandleText,
  indentAgentBodyContinuationLines,
  AGENT_BODY_CONTINUATION_PREFIX,
  formatAgentInboxPreviewText,
  renderThirdPartyEventPayload,
  thirdPartyEventPayloadForAgent,
  thirdPartyEventInboxItemTarget,
  formatInboxMessageTarget,
  thirdPartyEventShortId,
  asAxSurfaceText,
  AGENT_INBOX_REMINDER_TARGET_PREFIX,
  formatAgentInboxAppItems,
  formatAgentInboxNotice,
  mergeAgentInboxNoticeRows,
  foldAgentOneLineText,
  type AgentConfig,
  type AgentStartOpenTasks,
  type AgentInboxAppItem,
  type AgentInboxItemRow,
  type AgentMessage,
  isThirdPartyEventsTarget,
  type AxSurfaceText,
  type MachineToServerMessage,
} from "@botiverse/raft-shared";
import {
  formatAgentInboxDelta,
  formatAgentReplyAffordanceSuffix,
  projectAgentInboxLatestPreviews,
  projectAgentInboxSnapshot,
  type AgentInboxTargetRow,
} from "./agentInboxProjection";
import { formatAttachmentSuffix, type AttachmentDownloadHintStyle } from "./attachmentFormatting";
import type { AgentProxyVisibleMessage } from "./agentCredentialProxy";
import { isReminderDueInboxItem } from "./apps/reminder/inboxDefinition";
import { formatAgentMessageVisibleTarget } from "./agentVisibleDeliveryLedger";
import type { RuntimeDriver } from "./drivers/types";
import { isInboxRowsConversation, type InboxRowsCovered } from "./inboxRowsAsk";

const RESPONSE_TARGET_HINT =
  "Reply in the channel or create/reply in a thread as appropriate; use each message's `target` and `msg` fields to choose the exact target.";

/** #30 (Sage's wording): a Worker's turn of only its parent's `raft worker send` lines ends with this, not RESPONSE_TARGET_HINT. */
const WORKER_PARENT_RESPONSE_HINT = "Answer with raft worker report; do not send a message for this.";

/** Its parent's own line to a Worker (`raft worker send`), not the daemon's notice on the same `worker:parent`. */
function isWorkerParentSend(message: AgentMessage): boolean {
  return (message as { display_target?: string }).display_target === "worker:parent" && message.sender_type !== "system";
}

/** #37: its parent's line sent to several Workers at once (`raft worker send --all / --to`). */
function isWorkerParentBroadcast(message: AgentMessage): boolean {
  return isWorkerParentSend(message) && Boolean(message.worker_broadcast);
}

/** The line a turn ends with: only broadcasts, the broadcast's; only the parent's sends, #30's; anything from a conversation, the usual one. */
function responseHintOf(messages: readonly AgentMessage[]): string {
  if (messages.length === 0 || !messages.every(isWorkerParentSend)) return RESPONSE_TARGET_HINT;
  return messages.every(isWorkerParentBroadcast) ? WORKER_BROADCAST_RESPONSE_HINT : WORKER_PARENT_RESPONSE_HINT;
}

// AxSurfaceText brand + mint live in @botiverse/raft-shared (next to Brand, per
// brandedIds doctrine) so drivers/types can name the type without a cycle.
export type { AxSurfaceText } from "@botiverse/raft-shared";

export interface AxSurfaceExample<A extends readonly unknown[]> {
  readonly title?: string;
  /** One invocation's arguments, typechecked against the formatter's own parameter tuple. */
  readonly args: A;
}

export interface AxSurfaceOptions<A extends readonly unknown[]> {
  /** REQUIRED and non-empty (@xxchan ruling): a surface without an example does not compile. */
  readonly examples: readonly [AxSurfaceExample<A>, ...AxSurfaceExample<A>[]];
}

export type AxSurfaceMeta<A extends readonly unknown[]> = {
  readonly axDescription: string;
  readonly axExamples: readonly AxSurfaceExample<A>[];
};

/**
 * Define a registered agent-visible runtime-input surface. Sole public brand
 * outlet on the daemon side (besides the pinned adoptAxSurfaceText escape):
 * the ax-surfaces manifest is generated by scanning `axSurface(`/
 * `axSurfaceLiteral(` call sites, so defining a surface and registering it are
 * the same act. Description AND at least one typed example live in the same
 * expression; the AX HTML renders fn(...example.args) via the attached
 * axExamples. Descriptions must be string literals.
 */
export function axSurface<A extends readonly unknown[]>(
  description: string,
  format: (...args: A) => string,
  options: AxSurfaceOptions<A>,
): ((...args: A) => AxSurfaceText) & AxSurfaceMeta<A>;
export function axSurface<A extends readonly unknown[]>(
  description: string,
  format: (...args: A) => string | null,
  options: AxSurfaceOptions<A>,
): ((...args: A) => AxSurfaceText | null) & AxSurfaceMeta<A>;
export function axSurface<A extends readonly unknown[]>(
  description: string,
  format: (...args: A) => string | null,
  options: AxSurfaceOptions<A>,
): ((...args: A) => AxSurfaceText | null) & AxSurfaceMeta<A> {
  const wrapped = (...args: A) => format(...args) as AxSurfaceText | null;
  return Object.assign(wrapped, { axDescription: description, axExamples: options.examples });
}

/** Literal (argument-free) registered surface. */
export function axSurfaceLiteral(description: string, text: string): AxSurfaceText {
  void description;
  return text as AxSurfaceText;
}

export function composeAxSurfaces(...parts: readonly AxSurfaceText[]): AxSurfaceText {
  return asAxSurfaceText(parts.join(""));
}

/**
 * Adapter-boundary escape hatch for runtime input that is not produced by a
 * registered formatter in this turn: a resume prompt restored from persisted
 * state, and a standing prompt built by the driver (itself the registered
 * standing_prompt surface, typed at the RuntimeDriver seam as string).
 * Do not add call sites to satisfy the compiler — register a formatter
 * instead. The registry drift test pins the exact call-site count in
 * agentProcessManager.ts.
 */
export const adoptAxSurfaceText = (text: string): AxSurfaceText => asAxSurfaceText(text);

type IncomingMessageFormatOptions = {
  attachmentHint?: AttachmentDownloadHintStyle;
  /** Task v2: the task reply hints already shown in this delivery. The hint
   *  is given once per task conversation per delivery, not on every message. */
  shownTaskReplyHints?: Set<string>;
  /**
   * Focus (docs/contracts/agent-focus.md): print the line that says what Raft
   * focused by itself (`AgentMessage.focus_change`) above the message that
   * carries it. Off unless the host renders a body for an agent whose config
   * has `agentFocus`; off, every output is as before.
   */
  focus?: boolean;
  /** The writing: attached frames under a message whose header says `frames=1` (default: the shared switch, RAFT_MESSAGE_FRAMES_WRITING). */
  frames?: boolean;
};

/** What a host passes to the message formatters about Focus; `frames` is the writing (tests only: hosts leave it to the shared switch). */
export type RuntimeInputFocusOptions = { focus?: boolean; frames?: boolean };

const FOCUS_CHANGE_REASON_TEXT: Readonly<Record<string, string>> = {
  mentioned: "because you were @mentioned there",
  dm: "because it is a direct message to you",
  task_assigned: "because a task was assigned to you",
};

/**
 * A conversation target that cannot be printed in the line as it is: a
 * control character or a line break would break the one line, a bidi
 * control would reorder what is shown, `]` would end
 * its bracket early, and `$`, a backtick or a backslash would be read by a
 * shell inside the double quotes of the undo command (targets are quoted
 * with JSON.stringify, as the neighbouring prefix block does).
 */
const FOCUS_CHANGE_UNPRINTABLE_TARGET = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\]$`\\]/u;

/** The targets of a `focus_change` list that are printed; one that cannot be printed safely is left out. */
const focusChangeTargets = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((target): target is string => typeof target === "string" && target.length > 0 && !FOCUS_CHANGE_UNPRINTABLE_TARGET.test(target))
    : [];

/**
 * The one line that tells an agent Raft focused a conversation by itself, or
 * "" when nothing new was focused (or no focused target can be printed).
 * Targets are printed as the Server sent them. It makes no claim about read state: the read position moves only
 * when the Server applies the Computer's report, and only contiguously.
 */
export function formatFocusChangeLine(change: AgentMessage["focus_change"]): string {
  const focused = focusChangeTargets(change?.focused);
  if (!change || focused.length === 0) return "";
  const unfocused = focusChangeTargets(change.unfocused);
  const because = Object.hasOwn(FOCUS_CHANGE_REASON_TEXT, change.reason) ? ` ${FOCUS_CHANGE_REASON_TEXT[change.reason]}` : "";
  const keep = unfocused.map((target) => `raft focus ${JSON.stringify(target)}`).join(" or ");
  const madeRoom = unfocused.length > 0
    ? ` To make room, Raft unfocused ${unfocused.join(" and ")}. To keep ${unfocused.length === 1 ? "it" : "one"}: ${keep}; Raft keeps what you focused yourself until it has been quiet for 2 hours.`
    : "";
  const undo = focused.map((target) => `raft unfocus ${JSON.stringify(target)}`).join(" or ");
  return `[Raft focused ${focused.join(" and ")}${because}. New messages there now arrive in full.${madeRoom} To undo: ${undo}]`;
}

/** Focus: the most content bytes (utf8) one focused message may have and still be written in full. */
export const FOCUSED_BODY_MAX_MESSAGE_BYTES = 16 * 1024;
/** Focus: the most content bytes (utf8) the focused bodies of one write may have together. */
export const FOCUSED_BODY_MAX_WRITE_BYTES = 32 * 1024;

/** Which limit made a focused message a notice row. */
export type FocusedBodyLimit = "message" | "write";
/** Why a focused message is a row: the limit that cut its conversation, or `after_row` when the caller had already made an earlier message of it a row. */
export type FocusedBodyRowCause = FocusedBodyLimit | "after_row";

/** What `selectFocusedBodies` decided for the focused messages of one write. */
export interface FocusedBodySelection<T> {
  /** Written in full, in delivery order. */
  bodies: T[];
  /** Listed as notice rows instead, in delivery order, each with the limit that cut its conversation. */
  rows: Array<{ message: T; limit: FocusedBodyRowCause }>;
}

/** The size the Focus limits and `focused_bytes_count` measure: the content's utf8 bytes. */
export function focusedBodyBytes(message: Pick<AgentMessage, "content">): number {
  return Buffer.byteLength(message.content ?? "", "utf8");
}

/**
 * Focus (docs/contracts/agent-focus.md, "Size limits"): the messages of one
 * write that are written into the model in full because their conversation
 * is in the agent's focus set (`focused`, set by the Server per recipient),
 * and the focused ones that are listed as notice rows instead. `enabled` is
 * the agent's current `AgentConfig.agentFocus === true`; otherwise the tag is
 * ignored and nothing is selected. The one rule, for both hosts and a start:
 *
 * The focused messages are walked in delivery order, oldest first, spending
 * one budget of FOCUSED_BODY_MAX_WRITE_BYTES for the write. Within each
 * conversation, the first one that does not fit (itself over
 * FOCUSED_BODY_MAX_MESSAGE_BYTES, or over what is left of the budget) and
 * every later focused message of that conversation become rows, so a
 * conversation is never shown with a hole. A cut in one conversation leaves
 * the others alone.
 *
 * `shownAnyway`: messages this write shows in full whatever their tag (a
 * thread-context body, a catch-up message). One that is also focused is
 * always a body: demoting it would save nothing. It spends no budget and is
 * no cut point, and a cut earlier in its conversation does not reach it.
 *
 * `rowConversations`: conversations (`channel_id`) of which this write
 * already lists a focused message as a row for another reason (the older
 * host: a body the runtime rejected in this turn). They start out cut, so a
 * later focused message of one is a row too (`after_row`).
 */
export function selectFocusedBodies<T extends Pick<AgentMessage, "focused" | "content" | "channel_id">>(
  messages: readonly T[],
  enabled: boolean,
  shownAnyway?: ReadonlySet<T>,
  rowConversations?: Iterable<string>,
): FocusedBodySelection<T> {
  const selection: FocusedBodySelection<T> = { bodies: [], rows: [] };
  if (!enabled) return selection;
  let budget = FOCUSED_BODY_MAX_WRITE_BYTES;
  const cut = new Map<string, FocusedBodyRowCause>();
  for (const conversation of rowConversations ?? []) cut.set(conversation, "after_row");
  for (const message of messages) {
    if (message.focused !== true) continue;
    if (shownAnyway?.has(message)) {
      selection.bodies.push(message);
      continue;
    }
    const size = focusedBodyBytes(message);
    const limit: FocusedBodyRowCause | undefined = cut.get(message.channel_id)
      ?? (size > FOCUSED_BODY_MAX_MESSAGE_BYTES ? "message" : size > budget ? "write" : undefined);
    if (limit) {
      cut.set(message.channel_id, limit);
      selection.rows.push({ message, limit });
      continue;
    }
    budget -= size;
    selection.bodies.push(message);
  }
  return selection;
}

function getMessageShortId(messageId: string): string {
  return messageId.startsWith("thread-") ? messageId.slice(7) : messageId.slice(0, 8);
}

function formatSenderHandle(message: { sender_name: string; sender_type?: unknown; sender_no_current_handle?: boolean; sender_description?: string | null; sender_timezone?: string | null; sender_origin?: unknown; external_sender?: unknown }): string {
  // sender_name / sender_description are free text on the header line;
  // formatSenderHandleText prefixes their continuation lines. An outside
  // sender's origin (`— from another server (/acme)`, `— guest`) stands where
  // a description would, its slug validated by the shared formatter. An
  // author that is not a Raft account (`external_sender`) reads
  // `slack:"Cindy Z"`, never `@…`. A sender the Server marks as not a live
  // account (`sender_no_current_handle`) reads as the fixed word alone.
  return formatSenderHandleText(message.sender_name, message.sender_description ?? null, message.sender_timezone ?? null, message.sender_origin, message.external_sender, formatAgentFormerSender(message.sender_no_current_handle, message.sender_type));
}

function formatVisibleActorType(type: AgentMessage["sender_type"]): string {
  return ` type=${type}`;
}

/**
 * A row of a thread context (the parent message, a recent reply):
 * `- [msg=… seq=… time=… type=…] @sender — description: body`. In the new
 * writing (`frames`) the sender's description is an `about` frame under the
 * row and the row's header says `frames=1`, as a message's does; a row whose
 * sender is not a handle keeps today's writing whole.
 */
function formatThreadContextMessage(
  message: NonNullable<AgentMessage["thread_join_context"]>["parent_message"],
  frames: boolean,
): string {
  const msgId = message.message_id ? getMessageShortId(message.message_id) : "-";
  const time = message.timestamp ? formatUtcTimestamp(message.timestamp) : "-";
  // A sender the Server marks as not a live account: the fixed word, and no `about` frame.
  const former = formatAgentFormerSender(message.sender_no_current_handle, message.sender_type);
  const about = agentSenderAbout(message.sender_name, message.sender_description ?? null, message.sender_origin, message.external_sender, former);
  const header = formatRaftRowHeader([
    `msg=${raftRowHeaderValue(msgId)}`,
    ...(typeof message.seq === "number" ? [`seq=${message.seq}`] : []),
    `time=${raftRowHeaderValue(time)}`,
    `type=${raftRowHeaderValue(String(message.sender_type))}`,
    ...agentMessageChangeHeaderSlots(message).map((slot) => `${slot.key}=${slot.value}`),
  ], frames && raftMessageCanBeFramed({ about }));
  // A system row whose quoted values the Server marked: Raft's sentence, the values as frames under the row (new writing only).
  const system = header.framed ? agentSystemPartsPrint(message.system_parts, message.sender_type) : null;
  const content = system ? formatAgentSystemBody(system) : indentAgentBodyContinuationLines(message.content);
  if (!header.framed) return `- ${header.header} ${formatSenderHandle(message)}: ${content}`;
  const sender = formatSenderHandleText(message.sender_name, null, message.sender_timezone ?? null, message.sender_origin, message.external_sender, former);
  return `- ${header.header} ${sender}: ${content}${formatRaftAttachedFrames({ values: system?.values, about }).map((line) => `\n${line}`).join("")}`;
}

/** A Raft system app's non-empty payload; never an external app's (shared thirdPartyEventPayloadForAgent). */
function formatThirdPartyEventPayloadSuffix(message: AgentMessage): string {
  const event = message.third_party_event;
  const payload = event ? thirdPartyEventPayloadForAgent(event) : null;
  return payload ? `\npayload:\n${renderThirdPartyEventPayload({ payload, system_app: event?.system_app })}` : "";
}

function formatIncomingMessage(message: AgentMessage, options: IncomingMessageFormatOptions): string {
  // The rows of a thread context follow the same switch as the message itself.
  const contextRow = (row: NonNullable<AgentMessage["thread_join_context"]>["parent_message"]) => formatThreadContextMessage(row, options.frames ?? RAFT_MESSAGE_FRAMES_WRITING);
  const threadJoinPrefix = message.thread_join_context
    ? [
        "[Raft thread context: you were mentioned in a thread without model-visible context.]",
        // Raft's own lines: a target holding a line break is not named on them (raftOneLineValue).
        `parent: ${raftOneLineValue(message.thread_join_context.parent_target)}`,
        `thread: ${raftOneLineValue(message.thread_join_context.thread_target)}`,
        // A command names a target only when it can be typed: one holding a line break names none, and the line is left out.
        ...(raftHoldsLineBreak(message.thread_join_context.suggested_read_history_target)
          ? []
          : [`suggested next step: ${formatHint(RAFT_HINTS.messageRead({ target: message.thread_join_context.suggested_read_history_target }))}`]),
        "",
        "Parent message:",
        contextRow(message.thread_join_context.parent_message),
        "",
        `Recent thread context${message.thread_join_context.history_truncated ? " (truncated)" : ""}:`,
        message.thread_join_context.recent_messages.length > 0
          ? message.thread_join_context.recent_messages.map(contextRow).join("\n")
          : "- (no earlier thread replies)",
        "",
      ].join("\n")
    : "";
  // Task v2: a task's conversation is unfollowed with `raft task unfollow <ref>`.
  const reactivatedTaskRef = message.thread_follow_reactivation
    ? parseAgentTaskRef(message.thread_follow_reactivation.thread_target)
    : null;
  const threadFollowReactivationPrefix = message.thread_follow_reactivation
    ? [
        `[Raft ${reactivatedTaskRef ? "task" : "thread"} follow restored: this @mention re-subscribed you to ordinary replies in ${raftOneLineValue(message.thread_follow_reactivation.thread_target)}.]`,
        // A task ref here is rebuilt from the ref grammar (parseAgentTaskRef), which has no line break; a thread target that holds one names no command.
        ...(reactivatedTaskRef
          ? [`To stop those replies again: ${formatHint(RAFT_HINTS.taskUnfollow(reactivatedTaskRef.ref))}`]
          : raftHoldsLineBreak(message.thread_follow_reactivation.thread_target)
            ? []
            : [`To stop those replies again: raft thread unfollow --target ${JSON.stringify(message.thread_follow_reactivation.thread_target)}`]),
        "",
      ].join("\n")
    : "";
  // Worker v1: what the parent tells its Worker (`raft worker send`) reaches it from `worker:parent`, never a conversation.
  const target = (message as { display_target?: string }).display_target === "worker:parent" ? "worker:parent" : formatAgentMessageVisibleTarget(message);
  // A third-party event: the same id `message read` shows (its own id, shortened), whatever message_id carries.
  const msgId = message.third_party_event
    ? thirdPartyEventShortId(message.third_party_event)
    : message.message_id ? getMessageShortId(message.message_id) : "-";
  const time = message.timestamp ? formatUtcTimestamp(message.timestamp) : "-";
  // RFC 082: a card message says `card=r<revision>` (and `updated=` once replaced) in the header, never in the body;
  // what the card itself says follows the body (formatAgentMessageCardBlock).
  // Every slot is tested as it is printed (shared formatRaftMessageHeader).
  const slots = [
    ...raftMessageHeaderLeadSlots({ target, msg: msgId, time, type: String(message.sender_type) }),
    ...agentMessageCardHeaderSlots(message.message_card),
    // `edited=<UTC>` once the author edited it, `deleted=<UTC>` once it was deleted (the body is then the Server's placeholder).
    ...agentMessageChangeHeaderSlots(message),
  ];
  // A sender the Server marks as not a live account: the fixed word, and no `about` frame.
  const former = formatAgentFormerSender(message.sender_no_current_handle, message.sender_type);
  const about = agentSenderAbout(message.sender_name, message.sender_description ?? null, message.sender_origin, message.external_sender, former);
  const wanted = options.frames ?? RAFT_MESSAGE_FRAMES_WRITING;
  // Only the new writing reads the tasks as frames: today's prints them as it always has.
  const tasks = !wanted ? [] : agentMessageTaskFrames(target, message.source_tasks, {
    status: message.task_status,
    number: message.task_number,
    assigneeId: message.task_assignee_id,
    assigneeName: message.task_assignee_name,
    assigneeNoCurrentHandle: message.task_assignee_no_current_handle,
    // What today's writing prints for the assignee here: its kind and id.
    assigneeOriginal: message.task_assignee_id ? `${message.task_assignee_type ?? null}:${message.task_assignee_id}` : undefined,
  });
  // The new writing, unless the message cannot be printed in it: an app event
  // (its line names the app, and its payload stands where frames would), a
  // description with no handle to stand under or a task with no canonical ref
  // (raftMessageCanBeFramed), a download hint that is not a command.
  const frames = wanted
    && !message.third_party_event
    && raftMessageCanBeFramed({ about, tasks })
    && (options.attachmentHint ?? "slock_cli") === "slock_cli";
  const header = formatRaftMessageHeader(slots, frames);
  // An event of one of Raft's own system apps that came with the Server's marks: in the new writing it is printed from them, by the
  // one printer `raft message check` and an `inbox read` page use (shared formatAgentSystemAppEventLine). Null for every other event,
  // which keeps today's writing below.
  const framedEvent = wanted && message.third_party_event && (options.attachmentHint ?? "slock_cli") === "slock_cli"
    ? formatAgentSystemAppEventLine(message as unknown as Parameters<typeof formatAgentSystemAppEventLine>[0])
    : null;
  // Task v2: `raft task reply` is named on the first message of each task
  // conversation in a delivery; later ones carry only their target.
  let taskReplySuffix = formatAgentTaskReplySuffix(message);
  if (taskReplySuffix && options.shownTaskReplyHints) {
    if (options.shownTaskReplyHints.has(taskReplySuffix)) taskReplySuffix = "";
    else options.shownTaskReplyHints.add(taskReplySuffix);
  }
  const under = `${formatAgentReplyAffordanceSuffix(message)}${formatAgentMessageCardBlock(message.message_card, message.content)}${formatAgentMessageUiLine(message.message_ui)}`;
  let body: string;
  // The lineage line of the new writing: the very last line under the message (set below).
  let lineageLine = "";
  if (framedEvent !== null) {
    body = framedEvent;
  } else if (header.framed) {
    // Nothing of Raft's after the body on its line: the description, attachments, tasks and reply command are frames under it.
    // The lineage id is Raft's own: a line of its own, last under the message (the collector's chunk ends before it), never after the body.
    // One that is not an id is someone's text: a value frame.
    // The wire is untyped JSON: a value that is not a string is no id either, and is printed as its text in that frame.
    const lineageRaw: unknown = message.producerFactId;
    const lineageId = typeof lineageRaw === "string" ? lineageRaw.trim() : lineageRaw === null || lineageRaw === undefined ? "" : String(lineageRaw);
    const lineageLegal = typeof lineageRaw === "string" && /^[A-Za-z0-9_:/-]+$/.test(lineageId);
    // A system message whose quoted values the Server marked (system_parts): Raft's sentence on the line, the values as frames under it.
    // Raft's own later lines, where the Server flagged them, stand directly under the line behind `  ↳ `, before every frame.
    // A part this build does not know keeps the whole stored string, as before the field (shared agentSystemPartsPrint).
    const system = agentSystemPartsPrint(message.system_parts, message.sender_type);
    const attached = formatRaftAttachedFrames({
      values: [...header.values, ...(lineageId && !lineageLegal ? [{ of: "msg", key: "lineage", text: lineageId }] : []), ...(system?.values ?? [])],
      about,
      attachments: message.attachments,
      tasks,
      replyRef: taskReplySuffix ? formatAgentMessageTaskRef(message) : null,
    });
    const sender = formatSenderHandleText(message.sender_name, null, message.sender_timezone ?? null, message.sender_origin, message.external_sender, former);
    // The card's text, the generated view's marker and the Worker's note are frames too, through the shared writer (agentMessageUnderFrames).
    // The non-member notice comes after every frame: View Context ends a message at a `[Raft …]` line, so no frame may follow it.
    const underFrames = agentMessageUnderFrames({ card: message.message_card, ui: message.message_ui, body: message.content, note: message.worker_note });
    body = `${header.header} ${sender}: ${system ? formatAgentSystemBody(system) : indentAgentBodyContinuationLines(message.content)}${[...attached, ...underFrames].map((line) => `\n${line}`).join("")}${formatAgentReplyAffordanceSuffix(message)}`;
    if (lineageLegal) lineageLine = formatProducerFactLineageNote(lineageId);
  } else {
    const attachSuffix = formatAttachmentSuffix(message.attachments, options.attachmentHint);
    // Task v2 (server sets source_tasks only where task v2 conversations are on):
    // every task hanging under the message; otherwise the pre-v2 bracket as is.
    const taskSuffix = message.source_tasks?.length
      ? formatAgentSourceTasksSuffix(message.source_tasks, target)
      : message.task_status
        ? formatAgentTaskStatusSuffix(message.task_number, message.task_status, message.task_assignee_id ? ` assignee=${raftOneLineValue(`${message.task_assignee_type ?? null}:${message.task_assignee_id}`)}` : "")
        : "";
    const lineageSuffix = formatProducerFactLineageBracket(message.producerFactId);
    body = `${header.header} ${formatSenderHandle(message)}: ${indentAgentBodyContinuationLines(message.content)}${formatThirdPartyEventPayloadSuffix(message)}${attachSuffix}${taskSuffix}${taskReplySuffix}${lineageSuffix}${under}`;
  }
  // Worker v1: the note a Worker left when it ended waiting on someone, under the next message of its object.
  // In the new writing it is a `note` frame, printed above with the message's other frames.
  const workerNotedOnly = message.worker_note && !header.framed ? `${body}\n${formatWorkerNoteLine(message.worker_note)}` : body;
  // Worker v1: a message of the thread a task was asked in, while the task is with a Worker.
  const workerSourced = message.worker_source ? `${workerNotedOnly}\n${formatWorkerSourceLine(message.worker_source, raftOneLineValue(target))}` : workerNotedOnly;
  // Worker v1: a person's message its Worker did not answer while its turn ran, handed back.
  const workerHanded = message.worker_handed ? `${workerSourced}\n${formatWorkerHandedLine(message.worker_handed)}` : workerSourced;
  // Worker v1: a person's message a Worker took and ended without answering, handed back.
  const workerNoted = message.worker_unanswered ? `${workerHanded}\n${formatWorkerUnansweredLine(message.worker_unanswered)}` : workerHanded;
  // Channel mute hint (#wg-ax:#51): its one line under the message it rides on.
  // Only that hint: other attention hints stay in the inbox notice rows.
  const muteHint = message.attention_hint?.channel_mute ? formatAttentionHintLine(message.attention_hint) : "";
  // Open-card hint (shared openCardHint.ts): Raft's own lines under the message, outside its body.
  const underLines = [muteHint, ...formatOpenCardHintLines(message.open_card_hint)].filter(Boolean);
  const noted = `${underLines.length > 0 ? `${workerNoted}\n${underLines.join("\n")}` : workerNoted}${lineageLine}`;
  const skippedLine = formatCatchupSkippedEarlierLine(message.catchup_skipped_earlier, raftOneLineValue(target));
  // #37 (Sage): Raft's notice that the parent sent this to several Workers, a line of its own above the message, never in its body.
  const broadcastLine = message.worker_broadcast && isWorkerParentSend(message) ? formatWorkerBroadcastLine(message.sender_name, message.worker_broadcast.count) : "";
  const aboveLines = [skippedLine, broadcastLine].filter(Boolean);
  const messageBlock = aboveLines.length > 0 ? `${aboveLines.join("\n")}\n${noted}` : noted;
  const focusLine = options.focus === true ? formatFocusChangeLine(message.focus_change) : "";
  const focusChangePrefix = focusLine ? `${focusLine}\n` : "";
  const prefixes = [threadJoinPrefix, threadFollowReactivationPrefix, focusChangePrefix].filter(Boolean);
  return prefixes.length > 0 ? `${prefixes.join("\n")}\n${messageBlock}` : messageBlock;
}

function incomingMessageFormatOptionsForDriver(driver: RuntimeDriver): IncomingMessageFormatOptions {
  switch (driver.communication.chat) {
    case "slock_cli":
      return { attachmentHint: "slock_cli" };
  }
}

export const formatSystemNoticeRuntimeInput = axSurface(
  "System notice envelope around a single system message.",
  (message: AgentMessage, driver: RuntimeDriver, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string => {
  return (`System notice received:\n\n${formatIncomingMessage(message, { ...incomingMessageFormatOptionsForDriver(driver), frames })}\n\nRespond as appropriate. Complete all your work before stopping.\n${RESPONSE_TARGET_HINT}`);
},
  {
    examples: [{ args: [{ ...exampleMessage, sender_name: "System", sender_type: "system", content: "\ud83d\udccc Assigned @alice-agent to task #42 \"do the thing\"" }, exampleStdinDriver] }],
  },
);

export const formatConcreteMessagesRuntimeInput = axSurface(
  "New message(s) delivered into a turn: header, sender, content, and all suffix variants (attachments, task projection, third-party payload, thread-join context, follow reactivation, reply affordance).",
  (
  messages: readonly AgentMessage[],
  driver: RuntimeDriver,
  pendingInboxNotice?: string,
  focusOptions?: RuntimeInputFocusOptions,
): string => {
  const header = messages.length === 1 ? "New message received:" : "New messages received:";
  const shownTaskReplyHints = new Set<string>();
  const focus = { ...(focusOptions?.focus === true ? { focus: true } : {}), ...(focusOptions?.frames === undefined ? {} : { frames: focusOptions.frames }) };
  const concreteMessages = messages
    .map((message) => formatIncomingMessage(message, { ...incomingMessageFormatOptionsForDriver(driver), shownTaskReplyHints, ...focus }))
    .join("\n");
  // A turn that also holds a conversation's messages keeps the usual line: those are answered there.
  const responseHint = responseHintOf(messages);
  return (`${header}\n\n${concreteMessages}${pendingInboxNotice ? `\n\n${pendingInboxNotice}` : ""}\n\nRespond as appropriate. Complete all your work before stopping.\n${responseHint}`);
},
  {
    // Delivery examples cover all four target shapes (@xxchan 8/31):
    // channel, channel thread, dm, dm thread.
    examples: [{ title: "plain channel message", args: [[exampleMessage], exampleStdinDriver] }, { title: "newest-first catch-up with earlier skipped notice (#wg-ax:#60)", args: [[{ ...exampleMessage, seq: 47, catchup_skipped_earlier: { count: 12, before_seq: 47 } }], exampleStdinDriver] }, { title: "channel mute hint (#wg-ax:#51): its one line under the message it rides on", args: [[{ ...exampleMessage, attention_hint: channelMuteAttentionHint("#general", { count: 10, threshold: 10, thresholdIndex: 0, nextIn: 10 }, 123) }], exampleStdinDriver] }, { title: "channel thread (thread-join context prefix)", args: [[{ ...exampleMessage, channel_type: "thread", channel_name: "thread-aaaabbbb-0000-0000-0000-000000000000", parent_channel_name: "general", parent_channel_type: "channel", content: "@alice-agent what do you think?", mentioned: true, thread_join_context: { reason: "mentioned", parent_target: "#general", thread_target: "#general:aaaabbbb", suggested_read_history_target: "#general:aaaabbbb", parent_message: { message_id: "aaaabbbb-0000-0000-0000-000000000000", sender_name: "richard", sender_type: "human", content: "let's discuss the rollout plan", timestamp: EXAMPLE_T, seq: 90 }, recent_messages: [], history_truncated: true } }], exampleStdinDriver] }, { title: "dm", args: [[{ ...exampleMessage, channel_type: "dm", channel_name: "richard", content: "hey, can you help?" }], exampleStdinDriver] }, { title: "dm thread reply", args: [[{ ...exampleMessage, channel_type: "thread", channel_name: "thread-00000000-1111-2222-3333-444444444444", parent_channel_name: "richard", parent_channel_type: "dm", content: "following up in our DM thread" }], exampleStdinDriver] }, { title: "attachments + task bracket + non-member mention", args: [[{ ...exampleMessage, mentioned: true, non_member_mention: true, attachments: [{ id: "aaaa1111-0000-0000-0000-000000000000", filename: "spec.md", mimeType: "text/markdown", sizeBytes: 12345 }], task_status: "in_progress", task_number: 42, task_assignee_type: "agent", task_assignee_id: "agent-1" }], exampleStdinDriver] }, { title: "a card message (RFC 082): card=r1 in the header, the card's own text under the body", args: [[{ ...exampleMessage, sender_type: "agent", sender_name: "hands", content: "Build 1.19.0 failed", message_card: { revision: 1, updated_at: EXAMPLE_T, text: "Build 1.19.0 · [Failed]\n\n⚠️ Font file missing: NotoSans_CJK.ttf\n\n[Open build log](https://ci.example.com/builds/42)" } }], exampleStdinDriver] }],
  },
);

export const formatInboxUpdateRuntimeInput = axSurface(
  "[Raft inbox notice: ...] batched into a busy turn or delivered as a wake: per-target counts plus a bounded preview of each target's latest message (task #387); it reads nothing and advances no cursor.",
  (
  messages: readonly AgentMessage[],
  _driver: RuntimeDriver,
  totalPendingMessages: number = messages.length,
  options: InboxUpdateRenderOptions = {},
): string => {
  if (options.inboxItems === true) return formatInboxItemsWakeNotice(messages, totalPendingMessages, options);
  const rows = projectAgentInboxSnapshot(messages);
  const sources = options.previewMessageIds ? new Map<string, string>() : undefined;
  const previews = projectAgentInboxLatestPreviews(messages, sources);
  for (const row of rows) {
    const id = sources?.get(row.target);
    if (id && !isThirdPartyEventsTarget(row.target)) options.previewMessageIds?.add(id);
  }
  // Task v2: only when a task conversation is listed, so other notices keep their bytes.
  const taskReadNote = rows.some((row) => parseAgentTaskRef(row.target))
    ? " A task conversation (a `#channel:#7` target) is read with `raft task read <ref> --unread` and replied to with `raft task reply <ref>`."
    : "";
  return ([
    "[Raft inbox notice:",
    formatAgentInboxDelta(rows, { totalPendingMessages, previews }),
    "]",
    `These messages have not been read. Choose when to read them: \`raft message read --target <target> --unread\` reads one conversation's unread messages; \`raft inbox check\` lists every conversation with unread messages.${taskReadNote}`,
  ].join("\n"));
},
  {
    // Rows cover all four target shapes (@xxchan 8/31): channel, channel
    // thread, dm, dm thread.
    examples: [{ args: [[{ ...exampleMessage, mentioned: true }, { ...exampleMessage, message_id: "55555555-6666-7777-8888-999999999999", seq: 101, channel_type: "dm", channel_name: "richard" }, { ...exampleMessage, message_id: "aaaabbbb-0000-0000-0000-000000000000", seq: 102, channel_type: "thread", channel_name: "thread-aaaabbbb", parent_channel_name: "general", parent_channel_type: "channel" }, { ...exampleMessage, message_id: "ccccdddd-0000-0000-0000-000000000000", seq: 103, channel_type: "thread", channel_name: "thread-55555555", parent_channel_name: "richard", parent_channel_type: "dm" }], exampleStdinDriver, 7] }, { title: "inbox items on (RFC 081 D16): rows through the shared item-row formatter, each with its inbox read command", args: [[{ ...exampleMessage, mentioned: true }, { ...exampleMessage, message_id: "55555555-6666-7777-8888-999999999999", seq: 101, channel_type: "dm", channel_name: "richard" }], exampleStdinDriver, 7, { inboxItems: true }] }, { title: "inbox items on, with the wake-up's own details: the attention hint line and the non-member line", args: [[{ ...exampleMessage, mentioned: true, non_member_mention: true, attention_hint: { schema: ATTENTION_HINT_SCHEMA, trigger: "M2", scope: "#general", suggested_command: "raft channel mute \"#general\"", copy: "You've received 12 updates from #general with no action taken.", copy_version: ATTENTION_HINT_COPY_VERSION, epoch_ms: 123, thresholds: { K: 12, window_ms: 604800000 } } }], exampleStdinDriver, 1, { inboxItems: true }] }, { title: "inbox items on, with grouped third-party app events (the ones not in this list)", args: [[{ ...exampleMessage, mentioned: true }, { ...exampleMessage, message_id: "eeeeeeee-0000-4000-8000-000000000000", seq: 104, channel_id: "third-party-agent-events:agent-1", channel_type: "dm", channel_name: "third-party-agent-events:agent-1", sender_type: "third_party_app", sender_name: "stamp", content: "", third_party_event: { id: "eeeeeeee-0000-4000-8000-000000000000", kind: "notification", client_id: "stamp", client_name: "stamp", payload_hash: "0".repeat(64), payload: {}, expires_at: EXAMPLE_T, source: { client_id: "stamp", client_name: "stamp", oauth_client_id: "oauth-client-1", resource: "urn:raft:example" } } }], exampleStdinDriver, 2, { inboxItems: true }] }, { title: "inbox items on, third-party events: one the Server lists as an app item (its own row) and one it does not (the grouped row)", args: [[exampleThirdPartyEvent(201, "app:stamp/pr-13754"), exampleThirdPartyEvent(202), { ...exampleMessage, mentioned: true }], exampleStdinDriver, 3, { inboxItems: true }] }],
  },
);

/** Called only after a runtime accepts input containing these previews. */
export function reportInboxPreviews(agentId: string, previewMessageIds: ReadonlySet<string>, send: (frame: MachineToServerMessage) => void): void {
  const ids = [...previewMessageIds];
  for (let start = 0; start < ids.length; start += 100) {
    send({ type: "agent:inbox:previews_shown", agentId, messageIds: ids.slice(start, start + 100) });
  }
}

/**
 * What the agent's config says about the wake-up notice. `inboxItems` is
 * whether the Server has inbox items on (AgentConfig, on `agent:start` and
 * `server:features`); absent or false keeps today's notice byte for byte.
 */
export type InboxUpdateRenderOptions = {
  inboxItems?: boolean;
  /** Collected while rendering, reported only after the runtime accepts the notice. */
  previewMessageIds?: Set<string>;
  /**
   * Inbox items on: the Computer-local app items the notice is about.
   * `changed` (the items not noticed yet) picks the reminders that get a row;
   * `pending` (every item in the agent's app Inbox) fills each row with all of
   * that reminder's fired revisions not yet acked, as `inbox check` lists it.
   */
  appItems?: { changed: readonly AgentInboxAppItem[]; pending: readonly AgentInboxAppItem[] };
  /**
   * With `appItems`: when inbox items launched (the Server's
   * `AgentConfig.inboxItemsLaunchAt`, read by inboxItemsLaunchAtMs), or null
   * when the daemon does not know it.
   * RFC 081 D9: only a reminder fired since then is a Server item (its
   * `reminder:` row and `read:` resolve); every other reminder stays on the
   * old path, in the daemon section. Unknown: every reminder does.
   */
  inboxItemsLaunchAtMs?: number | null;
  /** For a row's `latest … ago`; without it no row shows an age. */
  nowMs?: number;
  /**
   * Inbox items on: now, for a waiting row's `waiting 1h 12m` (a person is
   * waiting on the agent there, agentInboxWaiting.ts). Without it (nor
   * `nowMs`) such a row says `waiting` with no length.
   */
  waitingNowMs?: number;
  /**
   * Inbox items on, and the host asks the Server for its rows
   * (`inbox_notice_server_rows_v0`, inboxRowsAsk.ts): the notice is the one
   * with the Server's unread numbers (shared formatAgentInboxNotice). Absent
   * keeps the notice above byte for byte.
   */
  serverRows?: InboxNoticeServerRows;
};

export type InboxNoticeServerRows = {
  /** `new`: what arrived since the last notice. `away`: a start's notice. */
  reason: "new" | "away";
  /** The Server's answer cut down to the listed rows it covers (InboxRowsAsk.covered); read once, with the conversation rows about to be listed (inboxNoticeConversationRows). */
  covered(rows: readonly AgentInboxTargetRow[]): InboxRowsCovered;
  /** The `olderMessages` the session's last written notice returned. */
  previousOlderMessages: number | null;
  /** Told what was composed, so the host can keep `olderMessages` once the notice is written. Not called for the bare count. */
  composed?(notice: { olderMessages: number | null; answerUsed: boolean; listedRows: number; numberlessRows: number }): void;
};

/**
 * The flag a host reads from the config it renders a wake-up for, and (inbox
 * items on) the host's clock for how long a person has been waiting.
 */
export function inboxUpdateRenderOptions(config: Pick<AgentConfig, "inboxItems"> | null | undefined, waitingNowMs?: number): InboxUpdateRenderOptions {
  if (config?.inboxItems !== true) return {};
  return waitingNowMs === undefined ? { inboxItems: true } : { inboxItems: true, waitingNowMs };
}

/**
 * RFC 081 D16, with inbox items on: the wake-up rows render through the
 * shared item-row formatter, fed the same row data `raft inbox check` builds
 * for a daemon-pending target (agentInboxItemRowFromPendingTarget), so each
 * row carries its `raft inbox read --target <item>` command. The header and
 * the bracket stay as they are.
 */
/**
 * The shared pending-target row plus what the wake-up notice shows of the
 * target and `inbox check` does not: the attention hint and the non-member
 * guidance.
 */
function wakeUpItemRow(row: AgentInboxTargetRow, preview: { text: string; truncated: boolean } | undefined): AgentInboxItemRow {
  return {
    ...agentInboxItemRowFromPendingTarget(row, preview, { as: "unread" }),
    ...(row.attentionHint ? { attentionHint: row.attentionHint } : {}),
    ...(row.openCardHints ? { openCardHints: row.openCardHints } : {}),
    ...(row.flags.includes("non_member_mention") ? { nonMemberMention: true as const } : {}),
  };
}

type AppItem = Pick<AgentInboxItemRow, "kind" | "app" | "objectRef"> & { latest: AgentMessage; messages: AgentMessage[] };

/**
 * RFC 081, inbox items on: third-party events the Server lists as an inbox
 * item (`third_party_event.inbox_item_target`) form their own app row, by
 * that target, rather than counting in the grouped third-party events row.
 * The app it names is the event's own (`client_id`, `client_name`).
 */
function appItemRows(messages: readonly AgentMessage[]): Map<string, AppItem> {
  const apps = new Map<string, AppItem>();
  for (const message of messages) {
    const event = message.third_party_event;
    const item = event ? thirdPartyEventInboxItemTarget(message) : null;
    if (!event || !item) continue;
    const known = apps.get(item.target);
    if (known) {
      known.messages.push(message);
      if (isLaterMessage(message, known.latest)) known.latest = message;
      continue;
    }
    apps.set(item.target, {
      kind: item.objectRef ? "app" : "app_fallback",
      ...(event.client_id && event.client_name ? { app: { key: event.client_id, name: event.client_name } } : {}),
      ...(item.objectRef ? { objectRef: item.objectRef } : {}),
      latest: message,
      messages: [message],
    });
  }
  return apps;
}

/** By seq, then id: the projection's own order for a target's latest message. */
function isLaterMessage(a: AgentMessage, b: AgentMessage): boolean {
  const seqA = typeof a.seq === "number" ? a.seq : 0;
  const seqB = typeof b.seq === "number" ? b.seq : 0;
  return seqA !== seqB ? seqA > seqB : (a.message_id ?? "").localeCompare(b.message_id ?? "") > 0;
}

// What the Server writes before an event's summary (buildThirdPartyAgentMessage):
// `Third-party <kind>: ` for an external app, `System <kind>: ` for a system app.
const APP_EVENT_CONTENT_PREFIX = /^(?:Third-party|System) [a-z_]+: /u;

/**
 * The preview of an app item's latest event: its summary, the first line of
 * what the Server pushed without the line's `Third-party <kind>: ` prefix. A
 * preview only: nothing is marked seen for it (third-party events never are,
 * projectAgentInboxWholePreviewMessages).
 */
function appEventPreview(message: AgentMessage): { text: string; truncated: boolean } | null {
  if (typeof message.content !== "string") return null;
  const firstLine = message.content.split("\n", 1)[0] ?? "";
  return formatAgentInboxPreviewText(firstLine.replace(APP_EVENT_CONTENT_PREFIX, ""));
}

/**
 * RFC 081 §15.3: the Topic row fields of an app item, from what the Server
 * pushed with its events (`third_party_event.inbox_item_row`, only where the
 * wake rules are on): the latest event's title and `closed`, the newest Topic
 * name given, "followed again" when an event did, and whether the agent's CLI
 * has the unfollow and mute commands. None when the latest event carries no
 * row: the row reads as before.
 */
function appItemTopicFields(app: AppItem): Partial<AgentInboxItemRow> {
  const latest = app.latest.third_party_event?.inbox_item_row;
  if (!latest || typeof latest.title !== "string" || !latest.title) return {};
  const newestFirst = [...app.messages].sort((a, b) => (isLaterMessage(a, b) ? -1 : isLaterMessage(b, a) ? 1 : 0))
    .map((message) => message.third_party_event?.inbox_item_row)
    .filter((pushed): pushed is NonNullable<typeof pushed> => Boolean(pushed));
  const fields: Partial<AgentInboxItemRow> = { latestTitle: latest.title, latestTitleTruncated: latest.title_truncated === true };
  if (newestFirst.some((pushed) => pushed.choice_commands === true)) fields.choiceCommands = true;
  if (app.kind !== "app") return fields;
  const named = newestFirst.find((pushed) => typeof pushed.object_title === "string" && pushed.object_title);
  if (named) {
    fields.objectTitle = named.object_title!;
    fields.objectTitleTruncated = named.object_title_truncated === true;
  }
  if (latest.object_state === "closed") fields.objectState = "closed";
  if (newestFirst.some((pushed) => pushed.followed_again === true)) fields.followedAgain = true;
  return fields;
}

/** An app item's wake-up row: the app it is from, its event count and its latest event's summary (or, §15.3, its title); never the sender (D6). */
function wakeUpAppItemRow(row: AgentInboxTargetRow, app: AppItem): AgentInboxItemRow {
  const { latest, messages: _messages, ...fields } = app;
  return {
    ...agentInboxItemRowFromPendingTarget(row, appEventPreview(latest), { as: "unread" }),
    ...fields,
    mentions: 0,
    latestSender: fields.app ? { name: fields.app.name, type: "app" } : null,
    ...appItemTopicFields(app),
  };
}

/** A reminder revision the Server lists (D9): fired at or after the launch. Unknown launch or fire time: not listed. */
function firedSinceLaunch(item: AgentInboxAppItem, launchAtMs: number | null | undefined): boolean {
  return typeof launchAtMs === "number" && typeof item.createdAtMs === "number" && item.createdAtMs >= launchAtMs;
}

/** The reminders the Server lists: those with a pending revision fired since launch (`inbox check` hides every daemon copy of them). */
function listedReminderIds(options: InboxUpdateRenderOptions): Set<string> {
  return new Set((options.appItems?.pending ?? [])
    .filter((item) => isReminderDueInboxItem(item) && firedSinceLaunch(item, options.inboxItemsLaunchAtMs))
    .map((item) => item.sourceRef.id));
}

/**
 * RFC 081, inbox items on: a Computer-local reminder (the daemon's app Inbox)
 * as the item row the Server lists for it in `inbox check`
 * (listAgentReminderItems): `reminder:<id8>`, one `ack` per fired revision not
 * yet acked (oldest first), its title as the preview. Newest reminder first. Only
 * the reminders, and revisions, fired since launch (D9).
 */
function reminderItemRows(options: InboxUpdateRenderOptions): AgentInboxItemRow[] {
  const appItems = options.appItems;
  if (!appItems) return [];
  const listed = listedReminderIds(options);
  const changed = new Set(appItems.changed.filter((item) => isReminderDueInboxItem(item) && listed.has(item.sourceRef.id)).map((item) => item.sourceRef.id));
  const byReminder = new Map<string, AgentInboxAppItem[]>();
  for (const item of appItems.pending) {
    // The Server's row holds the revisions fired since launch only.
    if (!isReminderDueInboxItem(item) || !changed.has(item.sourceRef.id) || !firedSinceLaunch(item, options.inboxItemsLaunchAtMs)) continue;
    const group = byReminder.get(item.sourceRef.id);
    if (group) group.push(item);
    else byReminder.set(item.sourceRef.id, [item]);
  }
  const revision = (item: AgentInboxAppItem) => Number(item.sourceRef.revision);
  const firedAt = (item: AgentInboxAppItem) => item.createdAtMs ?? 0;
  const iso = (ms: number | undefined) => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
  return [...byReminder.values()]
    .map((group) => group.sort((a, b) => revision(a) - revision(b)))
    .sort((a, b) => firedAt(b.at(-1)!) - firedAt(a.at(-1)!))
    .map((group): AgentInboxItemRow => {
      const latest = group.at(-1)!;
      return {
        target: `${AGENT_INBOX_REMINDER_TARGET_PREFIX}${latest.sourceRef.id.slice(0, 8)}`,
        kind: "reminder",
        related: null,
        ack: group.map((item) => ({ app: "system.reminder" as const, id: item.sourceRef.id, revision: item.sourceRef.revision! })),
        unread: group.length,
        latestSender: null,
        preview: latest.title ?? null,
        previewTruncated: false,
        firstUnreadAt: iso(group[0]!.createdAtMs),
        latestAt: iso(latest.createdAtMs),
        preLaunch: false,
      };
    });
}

/**
 * The conversation rows a notice of `messages` lists, the ones the rows ask
 * names and may number (inboxRowsAsk.ts): not an app item's row and not the
 * grouped third-party events row, which are the Computer's own. The one
 * place that decides it, for the ask and for the notice.
 */
export function inboxNoticeConversationRows(messages: readonly AgentMessage[]): AgentInboxTargetRow[] {
  const apps = appItemRows(messages);
  return projectAgentInboxSnapshot(messages, undefined, { appInboxItemTargets: true })
    .filter((row) => !apps.has(row.target) && isInboxRowsConversation(row.channelId));
}

/**
 * The seqs of the messages a row lists: the ones projectAgentInboxSnapshot
 * put in that row's bucket (the same target, by the same rule), so the set is
 * exactly what the row's count stands for. A message with no seq is NaN: it
 * counts as newer than any Server row.
 */
function heldSeqsOf(messages: readonly AgentMessage[], target: string): number[] {
  return messages
    .filter((message) => (thirdPartyEventInboxItemTarget(message)?.target ?? formatInboxMessageTarget(message)) === target)
    .map((message) => (typeof message.seq === "number" ? message.seq : Number.NaN));
}

function formatInboxItemsWakeNotice(
  messages: readonly AgentMessage[],
  totalPendingMessages: number,
  options: InboxUpdateRenderOptions,
): string {
  const rows = projectAgentInboxSnapshot(messages, undefined, { appInboxItemTargets: true });
  const sources = options.previewMessageIds ? new Map<string, string>() : undefined;
  const previews = projectAgentInboxLatestPreviews(messages, sources);
  const apps = appItemRows(messages);
  const reminders = reminderItemRows(options);
  const targetItems = rows.map((row) => {
    const app = apps.get(row.target);
    return app ? wakeUpAppItemRow(row, app) : { ...wakeUpItemRow(row, previews.get(row.target)), previewMessageId: sources?.get(row.target) };
  });
  const items: AgentInboxItemRow[] = [...reminders, ...targetItems];
  const localItems = localOnlyAppItems(options);
  const rowOptions = {
    inboxRead: true,
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    ...(options.waitingNowMs === undefined ? {} : { waitingNowMs: options.waitingNowMs }),
  };
  const changedTargets = items.length + localItems.changed;
  if (options.serverRows && changedTargets > 0) {
    // A conversation row is matched to the Server's by its channel id; a
    // reminder, an app item and the grouped third-party events row are the
    // Computer's own and print as they are.
    const conversations = inboxNoticeConversationRows(messages);
    const conversationTargets = new Set(conversations.map((row) => row.target));
    const covered = options.serverRows.covered(conversations);
    const local = [
      ...reminders.map((row) => ({ channelId: null, row })),
      ...rows.map((row, index) => {
        const channelId = conversationTargets.has(row.target) ? row.channelId ?? null : null;
        return {
          channelId,
          row: targetItems[index]!,
          // What the Computer holds for the conversation, for a Server row that is behind (`withBehind`).
          ...(channelId === null ? {} : { heldSeqs: heldSeqsOf(messages, row.target), asked: covered.ids.has(channelId.toLowerCase()) }),
        };
      }),
    ];
    const merged = mergeAgentInboxNoticeRows(local, covered.response);
    collectPreviewMessageIds(merged, options);
    const notice = formatAgentInboxNotice({
      reason: options.serverRows.reason,
      rows: merged,
      rowOptions,
      ...(localItems.text ? { localSection: localItems.text, extraTargets: localItems.changed } : {}),
      older: covered.older,
      previousOlderMessages: options.serverRows.previousOlderMessages,
    });
    options.serverRows.composed?.({
      olderMessages: notice.olderMessages,
      answerUsed: covered.response !== null,
      listedRows: local.filter((entry) => entry.channelId !== null).length,
      numberlessRows: merged.filter((row) => row.unreadUnknown === true).length,
    });
    return notice.text;
  }
  // People waiting on the agent first, the longest wait first (shared
  // groupAgentInboxRows, as the notice with the Server's rows and `inbox
  // check` list them); with a backlog the header says how many.
  collectPreviewMessageIds(items, options);
  const groups = groupAgentInboxRows(items);
  const waitingHeader = groups.waiting.length > 0 && items.length > 1 ? `; ${formatAgentInboxPeopleWaiting(groups.waiting.length)}` : "";
  const listed = changedTargets === 0
    ? formatAgentInboxDelta(rows, { totalPendingMessages })
    : [
      `${formatAgentInboxDeltaHeader(changedTargets, totalPendingMessages)}${waitingHeader}`,
      ...layoutAgentInboxRowGroups(groups, (item) => formatAgentInboxItemRow(item, rowOptions)),
    ].join("\n");
  // The section `raft inbox check` prints for them, byte for byte (shared formatAgentInboxAppItems).
  const body = localItems.text ? `${listed}\n\n${localItems.text}` : listed;
  const notice = ["[Raft inbox notice:", body, "]"];
  // Each item row prints its own `read:` (and a reminder its `ack:`) command,
  // so the notice ends at its bracket (#wg-ax:#32: the sentence that used to
  // follow cost every agent ~60 tokens a notice). Only the bare count, with no
  // row to read from, still says where to look.
  if (changedTargets === 0) {
    notice.push("These messages have not been read. `raft inbox check` lists every item with unread messages.");
  }
  return notice.join("\n");
}

/**
 * Computer-local app items the Server does not list (every app's but the
 * reminder's, e.g. the cleaner's, and a reminder not fired since launch, D9):
 * `raft inbox check` shows them in its daemon section, `App items: N` and one
 * line each (formatAgentInboxAppItems), all of them; the notice shows the
 * same section when one of them is new.
 */
function collectPreviewMessageIds(rows: readonly AgentInboxItemRow[], options: InboxUpdateRenderOptions): void {
  if (!options.previewMessageIds) return;
  for (const row of rows) {
    if (row.kind === "conversation" && !isThirdPartyEventsTarget(row.target) && row.preview && row.previewMessageId) options.previewMessageIds.add(row.previewMessageId);
  }
}

function localOnlyAppItems(options: InboxUpdateRenderOptions): { changed: number; text: string } {
  const appItems = options.appItems;
  if (!appItems) return { changed: 0, text: "" };
  const listed = listedReminderIds(options);
  const isLocal = (item: AgentInboxAppItem) => !isReminderDueInboxItem(item) || !listed.has(item.sourceRef.id);
  const changed = appItems.changed.filter(isLocal).length;
  if (changed === 0) return { changed: 0, text: "" };
  return { changed, text: formatAgentInboxAppItems(appItems.pending.filter(isLocal)) };
}

export function formatUnreadSummaryRows(unreadSummary: Record<string, number> | undefined): string {
  return Object.entries(unreadSummary ?? {})
    // A target is the Server's: one holding a line break is not named (raftOneLineValue).
    .map(([target, count]) => `- ${raftOneLineValue(target)}: ${count} unread`)
    .join("\n");
}

export function formatUnreadSummaryAddendum(
  unreadSummary: Record<string, number> | undefined,
  leadLine: string,
): string {
  const rows = formatUnreadSummaryRows(unreadSummary);
  if (!rows) return "";
  return `\n\n${leadLine}\n${rows}\n\nUse the inbox/read commands at a natural breakpoint if you choose to inspect those targets.`;
}

export function inboxProjectionTraceAttrs(
  rows: readonly AgentInboxTargetRow[],
  pendingMessageCount: number,
): Record<string, unknown> {
  let maxPendingCount = 0;
  let mentionTargetCount = 0;
  let threadTargetCount = 0;
  let dmTargetCount = 0;
  let taskTargetCount = 0;
  let attentionHintTargetCount = 0;
  for (const row of rows) {
    maxPendingCount = Math.max(maxPendingCount, row.pendingCount);
    if (row.flags.includes("mention")) mentionTargetCount += 1;
    if (row.flags.includes("thread")) threadTargetCount += 1;
    if (row.flags.includes("dm")) dmTargetCount += 1;
    if (row.flags.includes("task")) taskTargetCount += 1;
    if (row.attentionHint) attentionHintTargetCount += 1;
  }
  return {
    target_count: rows.length,
    changed_target_count: rows.length,
    inbox_target_count: rows.length,
    pending_message_count: pendingMessageCount,
    max_pending_per_target: maxPendingCount,
    mention_target_count: mentionTargetCount,
    thread_target_count: threadTargetCount,
    dm_target_count: dmTargetCount,
    task_target_count: taskTargetCount,
    attention_hint_target_count: attentionHintTargetCount,
  };
}

export function projectThreadJoinContextsForRuntimeInput(
  messages: readonly AgentMessage[],
  getVisibleBoundary: (target: string) => number | undefined,
  renderContext = true,
): { messages: AgentMessage[]; renderedContextMessages: AgentMessage[] } {
  const selectedIndexByTarget = new Map<string, number>();
  for (let index = 0; renderContext && index < messages.length; index += 1) {
    const context = messages[index].thread_join_context;
    if (context && getVisibleBoundary(context.thread_target) === undefined) {
      selectedIndexByTarget.set(context.thread_target, index);
    }
  }

  const renderedContextMessages: AgentMessage[] = [];
  const projectedMessages = messages.map((message, index) => {
    const context = message.thread_join_context;
    if (!context) return message;
    if (selectedIndexByTarget.get(context.thread_target) === index) {
      renderedContextMessages.push(message);
      return message;
    }
    const { thread_join_context: _omitted, ...projected } = message;
    return projected;
  });
  return { messages: projectedMessages, renderedContextMessages };
}

// --- Wake/startup surfaces (moved verbatim from agentProcessManager.ts) ---
// These are agent-visible text faces. Every function here must stay pure and
// defined via axSurface() so the generated ax-surfaces.manifest.json stays complete.

// Claude Code 2.1.114 treats "follow your system prompt" style user turns as
// prompt-injection bait even when the prompt is supplied via --system-prompt-file.
// A neutral starter lets the native standing prompt drive startup/migration.
// A driver without a native standing prompt gets the prompt ahead of it in the
// same first input (applyFreshSessionStandingPrompt).
export const NATIVE_STANDING_PROMPT_STARTUP_INPUT: AxSurfaceText = axSurfaceLiteral(
  "Neutral starter turn for a fresh session whose standing prompt is already delivered (natively, or ahead of it in the first input).",
  "Start."
);

/**
 * The unread-summary targets the startup suffixes and the resume prompt render,
 * in order. `agent:turn:ended` reports exactly these as shown, so a target is
 * never reported unless its count went into the input.
 */
export function renderedUnreadSummaryTargets(unreadSummary: Record<string, number> | undefined): string[] {
  return Object.keys(unreadSummary ?? {});
}

function formatUnreadChannelLines(unreadSummary: Record<string, number>): string {
  let lines = "";
  for (const ch of renderedUnreadSummaryTargets(unreadSummary)) {
    // A target is the Server's: one holding a line break is not named (raftOneLineValue).
    lines += `\n- ${raftOneLineValue(ch)}: ${unreadSummary[ch]} unread`;
  }
  return lines;
}

export const formatOtherUnreadChannelsSuffix = axSurface(
  "Wake-delivery suffix listing other channels with unread counts.",
  (unreadSummary: Record<string, number> | undefined): string => {
  if (!unreadSummary || Object.keys(unreadSummary).length === 0) return ("");
  return (`\n\nYou also have unread messages in other channels:${formatUnreadChannelLines(unreadSummary)}\n\nList them: \`raft inbox check\``);
},
  {
    examples: [{ args: [exampleUnreadSummary] }],
  },
);

export const formatAppInboxNoticeSuffix = axSurface(
  "Start-input suffix telling a per-turn runtime that App items (reminders, cleaner hints) are pending in its Inbox: the app Inbox notice (appInboxNoticeText) after a blank line.",
  (notice: string): string => `\n\n${notice}`,
  {
    examples: [{ args: ["[Raft Inbox notice:\nApp items pending: 1\nRun `raft inbox check` to inspect them.]"] }],
  },
);

export const formatBoundedStartupUnreadSuffix = axSurface(
  "Resume catch-up suffix warning that the startup batch is bounded.",
  (unreadSummary: Record<string, number> | undefined): string => {
  if (!unreadSummary || Object.keys(unreadSummary).length === 0) return ("");
  return (`\n\nSome unread channels may not be included in this bounded startup batch:${formatUnreadChannelLines(unreadSummary)}\n\nList them: \`raft inbox check\``);
},
  {
    examples: [{ args: [exampleUnreadSummary] }],
  },
);

/** At most this many characters of an open task's title reach a resume prompt. */
export const RESUME_OPEN_TASK_TITLE_MAX_CHARS = 100;

// C0/C1 controls (line breaks among them) become a space before the one-line
// fold; invisible format characters (bidi marks, embeddings, overrides and
// isolates, zero-width spaces and joiners, word joiner, BOM) are removed. None
// may reach the prompt, where they could forge or reorder what is shown.
const OPEN_TASK_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/gu;
const OPEN_TASK_INVISIBLE_CHARS = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu;

/** A task title or ref (user text) as one bounded line. */
function openTaskLineText(text: string, maxChars: number): string {
  const flat = foldAgentOneLineText(text.replace(OPEN_TASK_CONTROL_CHARS, " ").replace(OPEN_TASK_INVISIBLE_CHARS, ""));
  const chars = [...flat];
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("").trimEnd()}…` : flat;
}

/**
 * The start named at least one open task (an older Server sends none). The
 * value was checked where the frame entered the daemon (normalizeAgentStartOpenTasks).
 */
export function hasResumeOpenTasks(openTasks: AgentStartOpenTasks | undefined): openTasks is AgentStartOpenTasks {
  return (openTasks?.tasks.length ?? 0) > 0;
}

/**
 * `- #proj:#4 [in_progress]` per task, its title on the next line behind `  │ `
 * (as the task notice prints one: a title is someone's text, and stands on no
 * line of Raft's), then how many more there are and where to list them.
 */
function formatOpenTaskLines(openTasks: AgentStartOpenTasks): string {
  let lines = "";
  for (const task of openTasks.tasks) {
    const title = openTaskLineText(task.title, RESUME_OPEN_TASK_TITLE_MAX_CHARS);
    lines += `\n- ${openTaskLineText(task.ref, 200)} [${task.status}]${title ? `\n${AGENT_BODY_CONTINUATION_PREFIX}${title}` : ""}`;
  }
  if (openTasks.more > 0) lines += `\n- …and ${openTasks.more} more: \`raft task list --mine\``;
  return lines;
}

// The CLI's own vocabulary (raftCliGuide): a finished task is set `done`; one
// that waits on someone stays in_progress and is assigned to them.
const RESUME_OPEN_TASKS_ACTION =
  "Continue any unfinished one. If one is finished or waits on someone, update it the way your task guide says (`raft task update`, `raft task assign`). Stop only if none needs action from you.";

export const formatResumeUnreadSummaryPrompt = axSurface(
  "Constrained offline catch-up mode prompt (read listed channels once; act only if directly addressed). When the start names open tasks the agent holds, or continues an interrupted turn (`continueAfterCatchup`), it drops the unconditional stop. With inbox items on it names `raft inbox check` and `raft inbox read --target <item>` (there `raft message check` is gone).",
  (
  unreadSummary: Record<string, number>,
  _driver: RuntimeDriver,
  openTasks?: AgentStartOpenTasks,
  options: Pick<InboxUpdateRenderOptions, "inboxItems"> & { continueAfterCatchup?: boolean } = {},
): string => {
  const tasks = hasResumeOpenTasks(openTasks) ? openTasks : null;
  const continuesAfter = Boolean(tasks || options.continueAfterCatchup);
  const stop = continuesAfter ? "" : ", then stop";
  // Inbox items on: the `message check` ban goes (a removed command). "Once"
  // stays: a fired reminder stays listed until its ack, and a long item has
  // more pages, so "until the list is empty" would not end.
  const catchUp = options.inboxItems === true
    ? `Run \`raft inbox check\` once, then read each item it lists once with \`raft inbox read --target <item>\`${stop}.`
    : `Use \`raft message read\` to catch up on the channels listed above${stop}. Read each listed channel at most once unless a read fails. Do NOT call \`raft message check\` in this mode.`;
  const otherwise = continuesAfter
    ? "Otherwise, do NOT reply to what you read."
    : "Otherwise, do NOT send any message in this mode.";
  const prompt = `You have unread messages:${formatUnreadChannelLines(unreadSummary)}\n\n${catchUp} If the history reveals a direct request, assignment, @mention, review request, or task clearly addressed to you, switch into active handling instead of stopping: reply using \`raft message send --target <exact target>\` and claim the relevant task with \`raft task claim\` before starting work. ${otherwise}`;
  return tasks
    ? `${prompt}\n\nOpen tasks assigned to you:${formatOpenTaskLines(tasks)}\n\nAfter catching up: ${RESUME_OPEN_TASKS_ACTION}`
    : prompt;
},
  {
    examples: [
      { args: [exampleUnreadSummary, exampleStdinDriver] },
      { title: "with open tasks", args: [exampleUnreadSummary, exampleStdinDriver, exampleOpenTasks] },
      { title: "inbox items on", args: [exampleUnreadSummary, exampleStdinDriver, undefined, { inboxItems: true }] },
      { title: "interrupted turn continues after catch-up", args: [exampleUnreadSummary, exampleStdinDriver, undefined, { continueAfterCatchup: true }] },
    ],
  },
);

export const formatResumeOpenTasksPrompt = axSurface(
  "Startup prompt when nothing new arrived but the agent still holds open tasks (todo / in_progress): lists them (a few, then a count) and asks it to continue or update them instead of stopping.",
  (openTasks: AgentStartOpenTasks, _driver: RuntimeDriver): string => {
  return `No new messages. Open tasks assigned to you:${formatOpenTaskLines(openTasks)}\n\n${RESUME_OPEN_TASKS_ACTION}`;
},
  {
    examples: [
      { title: "a few tasks and more", args: [exampleOpenTasks, exampleStdinDriver] },
      { title: "one task", args: [{ tasks: [exampleOpenTask], more: 0 }, exampleRestartDriver] },
    ],
  },
);

export const formatResumeEmptyPrompt = axSurface(
  "Nothing-pending resume prompt when the start names no open tasks (an older Server, none held, or a daemon-initiated restart that knows none): continue unfinished work, else stop without replying.",
  (_driver: RuntimeDriver): string => {
  return "No new messages while you were away. If you were in the middle of a task, continue it; otherwise stop (no reply needed).";
},
  {
    examples: [{ title: "stdin-notification driver", args: [exampleStdinDriver] }, { title: "restart driver", args: [exampleRestartDriver] }],
  },
);

const INTERRUPTED_TURN_DRIFT_LABELS: Readonly<Record<string, string>> = {
  runtime: "runtime",
  model: "model",
  runtime_config: "runtime settings",
  env: "environment variables",
  provider: "model provider",
  execution_mode: "execution mode",
  managed_mcp: "connected tools",
};

export type InterruptedTurnContinuity = "resumed" | "fresh_with_context" | "fresh_no_context";

export const formatInterruptedTurnNote = axSurface(
  "Brief one-shot note injected when an explicit runtime-config edit stopped an active foreground turn partway so the replacement session checks half-done steps and continues that work.",
  (drift: readonly string[], continuity: InterruptedTurnContinuity, afterRestOfMessage = false): string => {
    const labels: string[] = [];
    for (const kind of drift) {
      const mapped = INTERRUPTED_TURN_DRIFT_LABELS[kind];
      if (mapped && !labels.includes(mapped)) labels.push(mapped);
    }
    const changed = labels.length > 0 ? labels.join(", ") : "runtime settings";
    const order = afterRestOfMessage ? "after handling the rest of this message, " : "";
    let body: string;
    if (continuity === "resumed") {
      body = `A step that was running may not have finished: check its result before repeating it, then ${order}continue that work.`;
    } else if (continuity === "fresh_with_context") {
      body = `This is a new session; the context above is what was kept from it. Check what was already done (messages sent, files changed) before repeating a step, then ${order}continue that work.`;
    } else {
      body = `This is a new session and nothing from that turn was carried over. Read MEMORY.md and your recent conversations to find what you were doing, check what was already done (messages sent, files changed) before repeating a step, then ${order}continue that work.`;
    }
    return `<interrupted-turn>\nYour previous turn was stopped partway to apply a settings change someone made (${changed}). ${body}\n</interrupted-turn>`;
  },
  {
    examples: [
      { title: "resumed session", args: [["runtime_config", "env"], "resumed", false] },
      { title: "fresh session with constructed context", args: [["model"], "fresh_with_context", false] },
      { title: "fresh session with no carried context", args: [["runtime"], "fresh_no_context", false] },
      { title: "resumed session followed by unread catch-up", args: [["model"], "resumed", true] },
    ],
  },
);

export const formatOpenToolCapNotice = axSurface(
  "One host-written line at the front of an agent's next input after Raft stopped its turn because an open tool call was silent past the open tool cap (#proj-raft-computer:#183) while messages waited: the call's result is unknown.",
  (toolName: string, callId: string | null, capMs: number, queuedCount: number): string => {
    const hours = Math.max(1, Math.round(capMs / 3_600_000));
    const call = callId ? `${toolName} (${callId})` : toolName;
    const waited = `${queuedCount} ${queuedCount === 1 ? "message" : "messages"}`;
    return `Your previous turn was stopped by Raft: tool call ${call} was silent for ${hours} h while ${waited} waited. Its result is unknown; check or re-run it before relying on it.\n\n`;
  },
  {
    examples: [
      { title: "a Bash call, two messages waiting", args: ["Bash", "toolu_01AbCdEf", 3 * 3_600_000, 2] },
      { title: "a call with no id, one message", args: ["mcp__chat__read", null, 3 * 3_600_000, 1] },
    ],
  },
);

// --- Runtime Profile control surfaces (moved verbatim from agentProcessManager.ts) ---

export type RuntimeProfileControlKind = "migration" | "daemon_release_notice";

export const RUNTIME_PROFILE_MIGRATION_MESSAGE_PREFIX = "runtime-profile-migration-";
export const RUNTIME_PROFILE_DAEMON_NOTICE_MESSAGE_PREFIX = "runtime-profile-daemon-release-";

export function runtimeProfileNotificationFromMessage(message: AgentMessage): { kind: RuntimeProfileControlKind; key: string } | null {
  if (message.message_id?.startsWith(RUNTIME_PROFILE_MIGRATION_MESSAGE_PREFIX)) {
    return { kind: "migration", key: message.message_id.slice(RUNTIME_PROFILE_MIGRATION_MESSAGE_PREFIX.length) };
  }
  if (message.message_id?.startsWith(RUNTIME_PROFILE_DAEMON_NOTICE_MESSAGE_PREFIX)) {
    return { kind: "daemon_release_notice", key: message.message_id.slice(RUNTIME_PROFILE_DAEMON_NOTICE_MESSAGE_PREFIX.length) };
  }
  return null;
}

/**
 * task #26: context the server writes for the agent about its own setup, not
 * a channel's content. Its `channel_id` is a label ("onboarding-context"),
 * not a channel: an inbox row for it would offer a `raft message read` that
 * cannot resolve, and the row would never clear. The daemon holds it instead
 * (serverContextLedger) and writes it ahead of the agent's next input.
 */
const SERVER_CONTEXT_CHANNEL_IDS: ReadonlySet<string> = new Set(["onboarding-context"]);

export function isServerContextMessage(message: AgentMessage): boolean {
  return message.sender_type === "system" && SERVER_CONTEXT_CHANNEL_IDS.has(message.channel_id ?? "");
}

export const formatSubagentsFinishedRuntimeInput = axSurface(
  "Wake written by the daemon when the last of the agent's subagents finished after its turn had ended, for a runtime that only queues their results for the next turn (Codex); the results themselves are the runtime's own notification items in the same turn.",
  (): string => "Your sub-agents have finished. Their results are above. Continue your work with them. Complete all your work before stopping.",
  { examples: [{ args: [] }] },
);

export const formatServerContextPrefix = axSurface(
  "Server-authored context for the agent about its own setup (e.g. the onboarding owner facts), written as its body ahead of the next runtime input.",
  (body: string): string => `${body}\n\n`,
  {
    examples: [{
      args: ["Onboarding context for this server (re-sent on every start; not a message to reply to):\nowner_name=Ada"],
    }],
  },
);

/**
 * Wrap a batch of inbox-pipeline runtime-profile notifications into a
 * single stdin prompt. This is the **live-delivery** path: the agent
 * process already exists and is reading stdin, and the server has just
 * pushed one or more messages whose `message_id` is a runtime-profile
 * prefix (`runtime-profile-migration-...` or
 * `runtime-profile-daemon-release-...`).
 *
 * Two call sites:
 * - spawn-time when the wakeMessage *itself* is a runtime-profile
 *   notification (no `runtimeProfileControl` config — the control was
 *   already pushed via the inbox before the agent woke);
 * - live delivery (`AgentProcessManager.deliverInbox`-equivalent) when
 *   a stdin batch contains one or more runtime-profile notifications.
 *
 * Returns `null` if the batch contains zero notifications or any
 * non-notification (the caller falls back to the regular new-message
 * prompt).
 *
 * Sibling: `formatRuntimeProfileControlStartupInput` handles the
 * spawn-time `AgentConfig.runtimeProfileControl` field path — that's
 * a single, non-message-shaped control attached to the spawn config
 * before the agent process exists. Both produce stdin prompts but the
 * upstream source differs (inbox-pipeline message batch vs spawn-config
 * field).
 */
export const formatRuntimeProfileControlPrompt = axSurface(
  "Runtime Profile notice wrapping a batch of inbox-pipeline runtime-profile notifications (live-delivery path).",
  (messages: AgentMessage[]): string | null => {
  const controls = messages.map((message) => ({
    message,
    notification: runtimeProfileNotificationFromMessage(message),
  }));
  if (controls.length === 0 || controls.some(({ notification }) => !notification || notification.kind !== "daemon_release_notice")) {
    return null;
  }

  const body = controls.map(({ message }) => message.content).join("\n\n---\n\n");

  return ([
    "Runtime Profile notice.",
    "",
    "Read the daemon release notice below before continuing. No chat reply or runtime control action is required — resume normal inbox processing afterward.",
    "",
    body,
  ].join("\n"));
},
  {
    examples: [{ args: [[{ ...exampleMessage, sender_name: "System", sender_type: "system", content: "Daemon v1.0.24 released: <release notice body>", message_id: "runtime-profile-daemon-release-example-key" }]] }],
  },
);

/**
 * Wrap the spawn-time `AgentConfig.runtimeProfileControl` field into
 * the agent's startup stdin input. This is the **spawn-time** path:
 * the agent process is just being created and there is no inbox /
 * stdin to receive a message-shaped notification yet, so the server
 * attached the control directly to the spawn config (see the JSDoc on
 * `AgentConfig.runtimeProfileControl` in `@botiverse/raft-shared`).
 *
 * One call site: in `startAgent`, when `runtimeProfileControl` is set
 * AND no `wakeMessage` exists. (When a `wakeMessage` exists and is
 * itself a runtime-profile notification, that takes precedence and
 * goes through `formatRuntimeProfileControlPrompt` instead.)
 *
 * Sibling: `formatRuntimeProfileControlPrompt` handles the inbox /
 * live-delivery message-batch path. Both produce stdin prompts but
 * the upstream source differs — config field vs message pipeline —
 * and they're invoked in mutually exclusive lifecycle moments.
 *
 * The two functions could be unified (rewrite spawn-time delivery to
 * inject a synthetic message into the inbox post-spawn), but the cost
 * is a new spawn-then-inject protocol time-window and is out of scope
 * here. Tracked separately if we ever do it.
 */
export const formatRuntimeProfileControlStartupInput = axSurface(
  "Runtime Profile daemon release notice attached to spawn config (spawn-time path).",
  (
  control: NonNullable<AgentConfig["runtimeProfileControl"]>,
  driver: RuntimeDriver,
): string => {
  void driver;
  return ([
    "Read the Runtime Profile daemon release notice from your system prompt before normal work.",
    "No chat reply or runtime control action is required for this notice. Stop after reading it; queued inbox messages will be delivered separately.",
    "",
    control.message,
  ].join("\n"));
},
  {
    examples: [{ args: [{ kind: "daemon_release_notice", message: "Daemon v1.0.24 released: <release notice body>" } as never, exampleStdinDriver] }],
  },
);

/**
 * RFC 071 F9: the spawn-time release notice when the same start also carries
 * the owed resume catch-up, and the standing prompt that holds the notice does
 * not reach the session. It goes ahead of the catch-up messages (the standing
 * prompt's startup step 0 orders the notice first); unlike
 * `formatRuntimeProfileControlStartupInput` it does not say "stop": the
 * messages follow in this same input.
 */
export const formatRuntimeProfileControlCatchupLead = axSurface(
  "Runtime Profile daemon release notice put ahead of the resume catch-up messages in the same start input (spawn-time path, RFC 071 F9).",
  (
  control: NonNullable<AgentConfig["runtimeProfileControl"]>,
  driver: RuntimeDriver,
): string => {
  void driver;
  return ([
    "Runtime Profile notice: read the daemon release notice below first. No chat reply or runtime control action is required for this notice; then handle the messages that follow.",
    "",
    control.message,
    "",
    "---",
    "",
    "",
  ].join("\n"));
},
  {
    examples: [{ args: [{ kind: "daemon_release_notice", message: "Daemon v1.0.24 released: <release notice body>" } as never, exampleStdinDriver] }],
  },
);

export function groupThreadJoinContextReceiptMessages(
  messages: readonly AgentMessage[],
): Map<string, AgentProxyVisibleMessage[]> {
  const messagesByTarget = new Map<string, AgentProxyVisibleMessage[]>();
  const add = (target: string, message: AgentProxyVisibleMessage) => {
    const targetMessages = messagesByTarget.get(target) ?? [];
    targetMessages.push(message);
    messagesByTarget.set(target, targetMessages);
  };

  for (const message of messages) {
    const context = message.thread_join_context;
    if (!context) continue;
    add(context.parent_target, context.parent_message);
    for (const recentMessage of context.recent_messages) {
      add(context.thread_target, recentMessage);
    }
  }
  return messagesByTarget;
}

/**
 * The ledger receipts for the thread-join packages rendered in one delivery.
 * A thread target's package advances that thread's model-seen boundary only
 * when it was shown whole. A truncated package (`history_truncated`) shows the
 * latest replies but not the older ones below them, so it records exact ids
 * only: the older replies stay unseen, and a send in that thread is still held
 * until the agent reads them. The parent target never advances either way
 * (`canAdvanceBoundaryForTarget`).
 */
export function threadJoinContextReceipts(
  messages: readonly AgentMessage[],
): Array<{ target: string; messages: AgentProxyVisibleMessage[]; source: "thread_join_context_rendered" | "thread_join_context_rendered_truncated" }> {
  const truncatedTargets = new Set<string>();
  for (const message of messages) {
    const context = message.thread_join_context;
    if (context?.history_truncated) truncatedTargets.add(context.thread_target);
  }
  return [...groupThreadJoinContextReceiptMessages(messages)].map(([target, contextMessages]) => ({
    target,
    messages: contextMessages,
    source: truncatedTargets.has(target) ? "thread_join_context_rendered_truncated" : "thread_join_context_rendered",
  }));
}
