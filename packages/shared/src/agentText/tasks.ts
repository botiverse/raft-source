// Canonical task text for agent-facing output (moved verbatim from the CLI's
// commands/task/_format.ts; the CLI wraps these in its axSurface registrations
// and pins the bytes with its snapshot tests). The line format is an AX
// contract, not an implementation detail.

import { formatHint, RAFT_HINTS, type RaftHintStyle } from "../agentOps/hint";
import { readRaftHint } from "../refusal";
import { formatUtcTimestamp } from "../utcTimestamp";
import { formatAgentTaskRef } from "./taskRef";
import { formatAgentInboxAgo } from "../agentInboxItemRow";
import { DM_PEER_KIND_SUFFIX_PATTERN } from "../dmPeerRef";
import { formatRaftAttachedFrames, formatRaftRowHeader, raftHoldsLineBreak, raftMessageCanBeFramed, raftOneLineValue, raftRowHeaderValue } from "./attachedFramesWrite";
import {
  formatAgentNotStartedTaskAssigneeLines,
  formatAgentPendingMentionActions,
  formatAgentSendDeliveryLines,
  normalizeAgentNotStartedAgents,
  normalizeAgentPendingMentionActions,
  normalizeAgentUnresolvedMentionHandles,
} from "./mentions";
import { AGENT_BODY_CONTINUATION_PREFIX, agentMessageChangeHeaderSlots, foldAgentOneLineText, formatAgentFormerSender, formatAgentMessageChangeHeaderFields, formatAgentSenderRef, formatAgentSystemBody, indentAgentBodyContinuationLines, parseAgentExternalSender, quoteAgentBodyLines, type AgentFormerSender } from "../agentMessageText";
import { isRaftFrameTaskRef, RAFT_FRAME_TASK_STATUS_RE, RAFT_MESSAGE_FRAMES_WRITING } from "./attachedFrames";
import { agentSystemPartsPrint } from "./systemParts";
import { AGENT_ROW_UNPRINTABLE, agentRowHandle, formatAgentRowTexts, formatAgentRowTextsUnder, hasAgentRowText, isAgentRowPlainSentence, isAgentRowTarget, type AgentRowText } from "./rowText";

/** Mirrors `TASK_CLAIM_REASON_ALREADY_CLAIMED_BY_YOU` on the shared root index (kept local so this module stays bundle-light). */
export const AGENT_TASK_CLAIM_REASON_ALREADY_CLAIMED_BY_YOU = "already claimed by you";

export interface AgentTaskLike {
  taskNumber?: number;
  status?: string;
  title?: string;
  description?: string | null;
  revision?: number | null;
  claimedById?: string | null;
  /** The assignee's handle. */
  claimedByName?: string | null;
  /** Whose name `claimedByName` is (`user`, `agent`). */
  claimedByType?: string | null;
  /** `true`: the Server says `claimedByName` is not a live account's own handle: printed as the fixed word of formatAgentFormerSender, never `@name`. */
  claimedByNoCurrentHandle?: boolean;
  /** The creator's display name — not a handle. */
  createdByName?: string | null;
  /** The creator's handle (servers before 2026-10 omit it). */
  createdByHandle?: string | null;
  /** Whose names `createdByHandle` / `createdByName` are (`user`, `agent`). */
  createdByType?: string | null;
  /** `true`: the Server says the creator's names are not a live account's own: printed as the fixed word of formatAgentFormerSender, never `@handle`. */
  createdByNoCurrentHandle?: boolean;
  createdByMembershipStatus?: "active" | "left" | "removed" | null;
  messageId?: string | null;
  /** Task v2: the chat message the task hangs under. */
  sourceMessageId?: string | null;
  /** Task v2: the conversation is a hidden anchor's thread, not a chat message's. */
  conversationAnchored?: boolean;
  /**
   * Task v2 (flag-on servers only): a task created before task v2 whose own
   * conversation does not exist yet. `messageId` is still the old host message,
   * whose thread is that message's replies — not the task's conversation.
   */
  conversationPending?: boolean;
  channelRef?: string;
  /** Task v2 (flag-on servers): the task's address, `#channel:#7`, when the server sends it. */
  taskRef?: string;
  isLegacy?: boolean;
  requiresResourceReceipt?: boolean;
  resourceReceiptRecordedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  [key: string]: unknown;
}

export interface AgentTaskListData {
  tasks?: AgentTaskLike[];
  coverage?: {
    status?: string;
    visibleChannelTypes?: string[];
    includesArchived?: boolean;
    inaccessibleScope?: string;
    reason?: string;
  };
  pagination?: {
    mode?: string;
    truncated?: boolean;
  };
}

function taskTimestamps(t: AgentTaskLike): string {
  const created = t.createdAt ? ` created=${formatUtcTimestamp(t.createdAt)}` : "";
  const updated = t.updatedAt ? ` updated=${formatUtcTimestamp(t.updatedAt)}` : "";
  return `${created}${updated}`;
}

// Active work first, then what waits, then what is over.
const TASK_STATUS_ORDER = ["todo", "in_progress", "in_review", "backlog", "done", "closed"] as const;

function oneLineTaskTitle(title: string | undefined): string {
  return foldAgentOneLineText(title ?? "");
}

/**
 * Task v2: the task's address (`#channel:#7`, `dm:@peer:#7`) when it is
 * addressed by ref — it has its own conversation, or it is a pre-v2 task
 * whose conversation is created on its first write. Null for a pre-v2 task
 * from an older Server that predates (or had not turned on) task v2 (pre-v2
 * output, unchanged).
 */
export function agentTaskV2Ref(
  task: { taskNumber?: number; taskRef?: string | null; conversationAnchored?: boolean; conversationPending?: boolean },
  channelRef: string | undefined,
): string | null {
  if (typeof task.taskRef === "string" && task.taskRef) return task.taskRef;
  if (!task.conversationAnchored && !task.conversationPending) return null;
  if (!channelRef || !Number.isInteger(task.taskNumber)) return null;
  return formatAgentTaskRef(channelRef, task.taskNumber!);
}

/**
 * agentTaskV2Ref as today's writing prints it at the head of a row: the ref,
 * or `?` when it holds a line break (raftOneLineValue). A ref holds its
 * board's name as the Server stores it, and the rest of such a name would
 * start lines of its own.
 */
function printedTaskV2Ref(task: Parameters<typeof agentTaskV2Ref>[0], channelRef: string | undefined): string | null {
  return raftOneLineValue(agentTaskV2Ref(task, channelRef));
}

/** Whether a ref can stand in a command: one that holds a line break could not be typed, so its command is left out. */
function isTypableRef(ref: string | null | undefined): ref is string {
  return typeof ref === "string" && ref.length > 0 && !raftHoldsLineBreak(ref);
}

/**
 * Task v2 row suffix: ` source=<short>` (the chat message the task was
 * created from) and, for a pre-v2 task, ` earlier=<thread target>` (its old
 * host message's thread, where its discussion before task v2 lives). The
 * task's own conversation is its ref, so no `conversation=` field.
 */
function taskV2MessageRefs(
  task: { messageId?: string | null; hostMessageId?: unknown; sourceMessageId?: string | null; conversationAnchored?: boolean; conversationPending?: boolean },
  channelRef: string | undefined,
): string {
  const source = task.sourceMessageId ? ` source=${task.sourceMessageId.slice(0, 8)}` : "";
  const hostMessageId = typeof task.hostMessageId === "string"
    ? task.hostMessageId
    : task.conversationPending ? task.messageId ?? null : null;
  const earlier = hostMessageId && channelRef && hostMessageId !== task.sourceMessageId
    ? ` earlier=${agentTaskThreadTarget(channelRef, hostMessageId)}`
    : "";
  return `${source}${earlier}`;
}

/**
 * ` msg=<short>`: a pre-v2 task's host message, whose thread is its
 * discussion (rows from older Servers without task v2). Task v2 rows
 * print their ref instead ({@link agentTaskV2Ref}, {@link taskV2MessageRefs}).
 */
function taskMessageRef(task: { messageId?: string | null }, _channelRef: string | undefined): string {
  return task.messageId ? ` msg=${task.messageId.slice(0, 8)}` : "";
}

/**
 * The creator as agent-facing text: `@handle`, as every other actor in CLI
 * output. `createdByName` is a display name, so a server that sends no handle
 * gets it as plain text, never @-prefixed (it would not resolve as a mention).
 */
function taskCreatorLabel(task: AgentTaskLike): string | null {
  if (task.createdByHandle) return `@${task.createdByHandle}`;
  return task.createdByName ? foldAgentOneLineText(task.createdByName) : null;
}

/**
 * The fixed word for a task's assignee the Server marks as not a live account
 * (`claimedByNoCurrentHandle`): `former agent` / `former member` by
 * `claimedByType`, in both writings; null for an assignee that is not marked.
 */
function taskFormerAssignee(task: { claimedByNoCurrentHandle?: unknown; claimedByType?: unknown }): AgentFormerSender | null {
  return formatAgentFormerSender(task.claimedByNoCurrentHandle, task.claimedByType);
}

/** The same for a task's creator (`createdByNoCurrentHandle`, `createdByType`): no name of theirs is printed, and no `[departed]` beside the word. */
function taskFormerCreator(task: AgentTaskLike): AgentFormerSender | null {
  return formatAgentFormerSender(task.createdByNoCurrentHandle, task.createdByType);
}

/** The assignee where a task's row or view names one: the fixed word, else `@name`, else `unknown` (no brackets: it is not a placeholder to fill in). */
function taskAssigneeLabel(task: { claimedByName?: string | null; claimedByNoCurrentHandle?: unknown; claimedByType?: unknown }): string {
  return taskFormerAssignee(task) ?? (task.claimedByName ? `@${task.claimedByName}` : "unknown");
}

/** The creator where a board row or the view names one: the fixed word, else the label with ` [departed]` for one who left; null for no creator. */
function taskCreatorText(task: AgentTaskLike): string | null {
  const former = taskFormerCreator(task);
  if (former) return former;
  const label = taskCreatorLabel(task);
  if (!label) return null;
  const departed = task.createdByMembershipStatus === "left" || task.createdByMembershipStatus === "removed";
  return `${label}${departed ? " [departed]" : ""}`;
}

/** Channel task board listing. */
export function formatAgentTaskList(channel: string, data: AgentTaskListData, statusFilter?: string, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (!data.tasks || data.tasks.length === 0) {
    return (`No${statusFilter && statusFilter !== "all" ? ` ${statusFilter}` : ""} tasks in ${raftOneLineValue(channel)}.`);
  }
  if (frames) {
    return `## Task Board for ${channel} (${data.tasks.length} tasks)\n\n${data.tasks.flatMap((task) => framedTaskBoardRow(task, channel)).join("\n")}`;
  }

  const formatted = data.tasks
    .map((t) => {
      const assignee = t.claimedById ? ` → ${taskAssigneeLabel(t)}` : "";
      const creatorText = taskCreatorText(t);
      const creator = creatorText ? ` (by ${creatorText})` : "";
      const v2Ref = printedTaskV2Ref(t, channel);
      const msgId = v2Ref ? taskV2MessageRefs(t, raftOneLineValue(channel)) : taskMessageRef(t, channel);
      const revision = Number.isInteger(t.revision) ? ` rev=${t.revision}` : "";
      const legacy = t.isLegacy ? " [LEGACY — read-only]" : "";
      const resourceReceipt = t.requiresResourceReceipt
        ? ` resource-receipt=${t.resourceReceiptRecordedAt ? "recorded" : "pending"}`
        : "";
      const descriptionPrefix = "  Current description: ";
      const details = t.description
        ? `\n${descriptionPrefix}${indentAgentBodyContinuationLines(t.description)}`
        : "";
      return `${v2Ref ?? `#${t.taskNumber}`} [${t.status}]${assignee}${creator}${msgId}${revision}${resourceReceipt}${taskTimestamps(t)}${legacy} Current title: ${oneLineTaskTitle(t.title)}${details}`;
    })
    .join("\n");

  return (`## Task Board for ${raftOneLineValue(channel)} (${data.tasks.length} tasks)\n\n${formatted}`);
}

/** Cross-channel --mine task listing with coverage notes. */
export function formatAgentMyTaskList(data: AgentTaskListData, statusFilter?: string, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  const tasks = data.tasks ?? [];
  const visibleTypes = data.coverage?.visibleChannelTypes?.join("|") ?? "unknown";
  const archived = data.coverage?.includesArchived ? "included" : "not included";
  const coverage = [
    `Coverage: ${data.coverage?.status ?? "unknown"}`,
    `visible types=${visibleTypes}`,
    `archived=${archived}`,
    `inaccessible scope=${data.coverage?.inaccessibleScope ?? "unknown"}`,
  ].join(" · ");
  const output = `Output: showing ${tasks.length} of ${tasks.length} visible matches · mode=${data.pagination?.mode ?? "unknown"} · truncated=${String(data.pagination?.truncated ?? "unknown")}`;
  const title = `## My assigned tasks on this server${statusFilter ? ` (status=${statusFilter})` : " (unfinished)"}`;

  if (tasks.length === 0) {
    return ([title, "", coverage, output, "", "No tasks matched in the covered visible scope."].join("\n"));
  }

  const grouped = new Map<string, AgentTaskLike[]>();
  for (const task of tasks) {
    // The frames writing groups by the status its heading can print.
    const status = frames ? framedTaskStatus(task.status ?? "unknown") : task.status ?? "unknown";
    const bucket = grouped.get(status) ?? [];
    bucket.push(task);
    grouped.set(status, bucket);
  }
  const statuses = [
    ...TASK_STATUS_ORDER.filter((status) => grouped.has(status)),
    ...[...grouped.keys()].filter((status) => !(TASK_STATUS_ORDER as readonly string[]).includes(status)).sort(),
  ];
  const sections = statuses.map((status) => {
    const rows = grouped.get(status)!;
    if (frames) return [`### ${status} (${rows.length})`, ...rows.flatMap((task) => framedMyTaskRow(task, status))].join("\n");
    const rendered = rows.map((task) => {
      // The board's ref is the Server's: one that holds a line break is `?` wherever this row prints it.
      const board = raftOneLineValue(task.channelRef);
      const channelRef = board ?? "<unresolved-visible-target>";
      const taskNumber = task.taskNumber ?? "?";
      const departedCreator = task.createdByMembershipStatus === "left"
        || task.createdByMembershipStatus === "removed";
      const formerCreator = taskFormerCreator(task);
      const creatorLabel = taskCreatorLabel(task);
      // A creator the Server marks as not a live account: the fixed word in angle brackets (one value of `by=`), no name.
      const creator = formerCreator
        ? ` by=<${formerCreator}>`
        : creatorLabel
          ? ` by=${creatorLabel.startsWith("@") ? creatorLabel : JSON.stringify(creatorLabel)}${departedCreator ? " creator=departed" : ""}`
          : "";
      const v2Ref = printedTaskV2Ref(task, board);
      const message = v2Ref ? taskV2MessageRefs(task, board) : taskMessageRef(task, board);
      const legacy = task.isLegacy ? " legacy=read-only" : "";
      const resourceReceipt = task.requiresResourceReceipt
        ? ` resource-receipt=${task.resourceReceiptRecordedAt ? "recorded" : "pending"}`
        : "";
      return `- ${v2Ref ?? `${channelRef} task #${taskNumber}`} [${status}]${creator}${message}${resourceReceipt}${taskTimestamps(task)}${legacy} Current title: ${oneLineTaskTitle(task.title)}`.trimEnd();
    });
    return [`### ${status} (${rows.length})`, ...rendered].join("\n");
  });

  return ([title, "", coverage, output, "", ...sections].join("\n"));
}

export interface AgentCreatedTask {
  taskNumber: number;
  messageId: string;
  title: string;
  status: string;
  claimedByType: "user" | "agent" | null;
  claimedById: string | null;
  claimedByName?: string | null;
  claimedAt: string | null;
  requiresResourceReceipt?: boolean;
  /** Task v2 only: the task has its own conversation (addressed as `#channel:#7`). */
  conversationAnchored?: boolean;
  sourceMessageId?: string | null;
  /** Task v2: the thread reply given as the source; `sourceMessageId` is its thread's root. */
  sourceThreadReplyId?: string;
  /** Task v2: the task's address, when the server sends it. */
  taskRef?: string;
}

export interface AgentCreateTasksData {
  tasks: AgentCreatedTask[];
  assignmentReceipt?: {
    messageId: string;
    content: string;
    assignee: string;
    state: "started" | "assigned";
  };
  /** The assignee is an agent that can't start (`AgentApiNotStartedAgent`). */
  notStartedAgents?: unknown;
}

/** Receipt for task create. */
export function formatAgentTasksCreated(channel: string, data: AgentCreateTasksData, style: RaftHintStyle = "cli", frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (frames) return framedTasksCreated(channel, data, style);
  const created = data.tasks
    .map((t) => {
      // A live account, as in the frames writing (framedTasksCreated): no mark to read.
      const assignee = t.claimedById
        ? (t.claimedByName ? `@${t.claimedByName}` : "unknown")
        : "unassigned";
      const resourceReceipt = t.requiresResourceReceipt ? " resource-receipt=pending" : "";
      const v2Ref = printedTaskV2Ref(t, channel);
      const label = v2Ref ?? `#${t.taskNumber}`;
      const messageRef = v2Ref ? taskV2MessageRefs(t, raftOneLineValue(channel)) : taskMessageRef(t, channel);
      return `${label} [${t.status}] assignee=${assignee} claimedAt=${t.claimedAt ?? "null"}${messageRef}${resourceReceipt} "${foldAgentOneLineText(t.title)}"`;
    })
    .join("\n");

  // Task v2: each task's conversation is its own, addressed by its ref.
  const v2 = data.tasks.some((t) => agentTaskV2Ref(t, channel));
  const threadHints = data.tasks
    .flatMap((t) => {
      const v2Ref = agentTaskV2Ref(t, channel);
      // A ref that cannot be typed has no reply line, and neither has a thread of a channel that cannot.
      if (!isTypableRef(v2Ref ?? channel)) return [];
      return [v2Ref
        ? `${v2Ref} → ${formatHint(RAFT_HINTS.taskReply(v2Ref), style)}`
        : `#${t.taskNumber} → ${formatHint(RAFT_HINTS.messageSend({ target: `${channel}:${t.messageId.slice(0, 8)}` }), style)}`];
    })
    .join("\n");
  const hintHeader = v2
    ? `To discuss each task in its own conversation${style === "cli" ? " (the reply body is read from stdin)" : ""}:`
    : "To follow up in each task's thread:";

  const receipt = data.assignmentReceipt
    ? `\n\nAssignment receipt (msg=${data.assignmentReceipt.messageId.slice(0, 8)}):\n${data.assignmentReceipt.content}`
    : "";

  // Task v2: work taken from a message is announced where its sender spoke,
  // the message's thread (what you understood and will do): they read that
  // thread, not the task's conversation (#wg-task-v2:98488173).
  // One reply per source message, whatever number of tasks came from it.
  const sourceTargets = new Map<string, string[]>();
  for (const t of data.tasks) {
    const v2Ref = agentTaskV2Ref(t, channel);
    if (!v2Ref || !t.sourceMessageId || !t.claimedById || t.status !== "in_progress") continue;
    // The line leads with the ref and sends to a thread of the channel: neither is named when it cannot be typed.
    if (!isTypableRef(v2Ref) || !isTypableRef(channel)) continue;
    const target = agentTaskThreadTarget(channel, t.sourceMessageId);
    sourceTargets.set(target, [...(sourceTargets.get(target) ?? []), v2Ref]);
  }
  const sourceHints = [...sourceTargets]
    .map(([target, refs]) => `${refs.join(", ")} → ${formatHint(RAFT_HINTS.messageSend({ target }), style)}`)
    .join("\n");
  const sourceHint = sourceHints
    ? `\n\nThe source message's thread now names this task. If you have not confirmed it there yet (what you understood and will do), do it now:\n${sourceHints}`
    : "";

  // A thread reply given as the source: the task hangs under the thread's
  // root message instead (one line per root, whatever number of tasks).
  const rootNotes = new Map<string, string>();
  for (const t of data.tasks) {
    if (!t.sourceThreadReplyId || !t.sourceMessageId) continue;
    rootNotes.set(t.sourceMessageId, `Source: the thread's root message msg=${t.sourceMessageId.slice(0, 8)} (you gave a reply in its thread, msg=${t.sourceThreadReplyId.slice(0, 8)}).`);
  }
  const rootNote = rootNotes.size > 0 ? `\n${[...rootNotes.values()].join("\n")}` : "";
  // The assignee can't start: it will not pick the task up until that is fixed.
  const notStarted = formatAgentNotStartedTaskAssigneeLines(
    normalizeAgentNotStartedAgents(data),
    data.tasks.length === 1 && isTypableRef(channel) ? formatAgentTaskRef(channel, data.tasks[0]!.taskNumber) : null,
  );
  const notStartedNote = notStarted ? `\n${notStarted}` : "";
  // No header with nothing under it: every reply line was left out (no ref that can be typed).
  const hints = threadHints || data.tasks.length === 0 ? `\n\n${hintHeader}\n${threadHints}` : "";

  return (`Created ${data.tasks.length} task(s) in ${raftOneLineValue(channel)}:\n${created}${notStartedNote}${rootNote}${receipt}${hints}${sourceHint}`);
}

export interface AgentClaimConflict {
  kind: "claim_conflict";
  conflictScope: "implementation_execution";
  blockedActions: string[];
  unblockedActionExamples: string[];
  /** `no_current_handle: true`: the Server says `name` is not a live account's own handle: printed as the fixed word of formatAgentFormerSender, never `@name`. */
  currentAssignee: { type: "user" | "agent"; name: string | null; no_current_handle?: unknown } | null;
  taskStatus: string | null;
  claimedAt: string | null;
  observedAt: string;
}

export interface AgentClaimResult {
  taskNumber?: number;
  messageId?: string;
  /** Task v2: the claimed task's conversation parent when it differs from `messageId` (claimed via its source message). */
  conversationMessageId?: string;
  /** Task v2 (flag-on servers): the task's address, `#channel:#7`. */
  taskRef?: string;
  success: boolean;
  reason?: string;
  conflict?: AgentClaimConflict;
}

const BLOCKED_ACTION_COPY: Record<string, string> = {
  start_conflicting_execution: "starting conflicting implementation/change work",
};

/**
 * The fixed word for a claim conflict's holder the Server marks as not a live
 * account (`currentAssignee.no_current_handle`): `former agent` / `former
 * member` by its type, in both writings and in the CLI's refusal line; null
 * for a holder that is not marked.
 */
export function claimConflictFormerHolder(conflict: { currentAssignee?: { type?: unknown; name?: unknown; no_current_handle?: unknown } | null } | null | undefined): AgentFormerSender | null {
  const holder = conflict?.currentAssignee;
  return holder ? formatAgentFormerSender(holder.no_current_handle, holder.type) : null;
}

function formatClaimConflict(label: string, conflict: AgentClaimConflict, frames = false): string {
  // The frames writing names the holder only as a handle, an action only by a word of the closed form, and the time only as a time.
  const holder = claimConflictFormerHolder(conflict) ?? (frames
    ? agentRowHandle(conflict.currentAssignee?.name) ?? "another actor"
    : conflict.currentAssignee?.name
      ? `@${conflict.currentAssignee.name}`
      : "another actor");
  const blocked = frames
    ? conflict.blockedActions.filter((action) => typeof action === "string" && FRAMED_WORD_RE.test(action)).map((action) => BLOCKED_ACTION_COPY[action] ?? action).join("; ")
    : conflict.blockedActions
      .map((action) => BLOCKED_ACTION_COPY[action] ?? action)
      .join("; ");
  const examples = (frames ? conflict.unblockedActionExamples.filter((example) => typeof example === "string" && FRAMED_WORD_RE.test(example)) : conflict.unblockedActionExamples).join(" · ");
  const observedAt = frames ? framedIsoTime(conflict.observedAt) ?? AGENT_ROW_UNPRINTABLE : conflict.observedAt;
  return [
    `${label}: Claim failed — ${holder} currently holds the implementation lock (assignment state as of ${observedAt}).`,
    `  Blocked: ${blocked}.`,
    // The frames writing left out every example that is not a word: then the line has nothing to say.
    ...(frames && !examples ? [] : [`  Not blocked by this claim conflict (each still subject to its own authority/policy): ${examples}.`]),
    `  This is not a ruling on who owns or leads this lane. If you are its canonical owner or believe it is misrouted: correct the routing in the original thread, or file request_reassign (a request — it does not itself reassign).`,
  ].join("\n");
}

export interface AgentClaimTasksData {
  results: AgentClaimResult[];
}

export function canonicalAgentTaskTarget(target: string): string {
  return target.replace(/^dm:user:/i, "dm:@");
}

export function agentTaskThreadTarget(target: string, messageId: string): string {
  return `${canonicalAgentTaskTarget(target)}:${messageId.slice(0, 8)}`;
}

/** Claim results incl. concurrency-lock guidance on failed claims. */
export function formatAgentClaimResults(channel: string, data: AgentClaimTasksData, style: RaftHintStyle = "cli", frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  // The frames writing: a ref the line cannot print is not one (the row falls back to its number or message id), and an id is printed only as an id.
  if (frames) data = { ...data, results: data.results.map((r) => framedClaimResult(r)) };
  const lines = data.results.map((r) => {
    const label = raftOneLineValue(r.taskRef) ?? (r.taskNumber ? `#${r.taskNumber}` : frames && !r.messageId ? `msg:${AGENT_ROW_UNPRINTABLE}` : `msg:${r.messageId}`);
    if (r.success) {
      if (r.taskRef) return `${label}: claimed`;
      // The frames writing took out an id that is not one (framedClaimResult): the unprintable mark stands in its place, never nothing.
      const msgShort = r.messageId ? r.messageId.slice(0, 8) : frames ? AGENT_ROW_UNPRINTABLE : "";
      return `${label} (msg:${msgShort}): claimed`;
    }
    if (r.reason === AGENT_TASK_CLAIM_REASON_ALREADY_CLAIMED_BY_YOU) {
      return `${label}: already claimed by you.`;
    }
    if (r.conflict?.kind === "claim_conflict") {
      return formatClaimConflict(label, r.conflict, frames);
    }
    const advice = "Do not start conflicting execution on this task or take over its scope without a redirect; a failed claim is a concurrency lock, not a ruling on lane ownership.";
    // The frames writing: a reason that is not one plain sentence (a line break, a bracket, a gutter character) stands under the line, behind the gutter.
    if (frames && r.reason && !isAgentRowPlainSentence(r.reason)) {
      return [`${label}: FAILED. ${advice}`, ...formatAgentRowTexts([{ label: "reason", text: String(r.reason) }])].join("\n");
    }
    return `${label}: FAILED — ${r.reason || "already claimed"}. ${advice}`;
  });

  const succeeded = data.results.filter((r) => r.success).length;
  const failed = data.results.length - succeeded;
  let summary = `${succeeded} claimed`;
  if (failed > 0) summary += `, ${failed} failed`;

  // Task v2: a claimed task is discussed in its own conversation (its ref).
  // A ref that cannot be typed (a line break in it) has no follow-up line and no `task view`.
  const claimedV2Refs = data.results.filter((r) => r.success && isTypableRef(r.taskRef)).map((r) => r.taskRef!);
  const claimedV2 = claimedV2Refs
    .map((ref) => `${ref} → ${formatHint(RAFT_HINTS.taskReply(ref), style)}`)
    .join("\n");
  const claimedMsgs = data.results
    // A thread of a channel that cannot be typed is not named.
    .filter((r) => r.success && !r.taskRef && r.messageId && isTypableRef(channel))
    .map((r) => `#${r.taskNumber} → ${formatHint(RAFT_HINTS.messageSend({ target: agentTaskThreadTarget(channel, r.conversationMessageId ?? r.messageId!) }), style)}`)
    .join("\n");
  // Answer the person who asked where they spoke: `task view` names who
  // created the task and the message it came from.
  const threadHint = claimedV2
    ? `\n\nFollow up in each task's conversation${style === "cli" ? " (the reply body is read from stdin)" : ""}:\n${claimedV2}\n\n${answerWhereTheySpoke(claimedV2Refs, style)}`
    : claimedMsgs
      ? `\n\nFollow up in each task's thread:\n${claimedMsgs}`
      : "";

  return (`Claim results (${summary}):\n${lines.join("\n")}${threadHint}`);
}

/** `#channel:#7` on a task v2 server (the server sends `taskRef`), `#7` otherwise. */
function taskLabel(taskNumber: number, taskRef?: string | null, frames = false): string {
  // The frames writing: a ref the line cannot print is not printed (the number stands for the task).
  if (frames) return framedPrintableTaskRef(taskRef) ?? `#${framedInteger(taskNumber)}`;
  // Today's writing: a ref that holds a line break prints `?` (raftOneLineValue).
  return raftOneLineValue(taskRef) || `#${taskNumber}`;
}

export function formatAgentTaskUnclaimed(taskNumber: number, taskRef?: string | null, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  return (`${taskLabel(taskNumber, taskRef, frames)} unclaimed — now open.`);
}

export function formatAgentTaskAssigned(taskNumber: number, assignee: string | null, taskRef?: string | null, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (frames) {
    const label = taskLabel(taskNumber, taskRef, true);
    if (!assignee) return `${label} unassigned — now open.`;
    // The assignee as the caller named it: printed only when it is a handle, with or without its `@`.
    const handle = agentRowHandle(String(assignee).replace(/^@/, ""));
    return handle ? `${label} assigned to ${String(assignee).startsWith("@") ? handle : handle.slice(1)}.` : `${label} assigned.`;
  }
  return (assignee
    ? `${taskLabel(taskNumber, taskRef)} assigned to ${assignee}.`
    : `${taskLabel(taskNumber, taskRef)} unassigned — now open.`);
}

/**
 * After an agent hands a task to a person with a reason (the assign
 * success's `handoff`, agentApiTaskAssignHandoffSchema): the Server's
 * conditional line and the reply step in this client's form. Null when there is no usable `handoff` (an agent assignee, yourself,
 * a clear, an unchanged assignment, an older Server). A tool-mode caller gets
 * the `tasks_reply` operation; a hint without one gives the note alone.
 */
export function formatAgentTaskHandoff(handoff: unknown, style: RaftHintStyle = "cli"): string | null {
  if (!handoff || typeof handoff !== "object") return null;
  const { note, next } = handoff as Record<string, unknown>;
  if (typeof note !== "string" || !note.trim()) return null;
  // The line, then the step. A hint a tool-mode caller cannot run (no `op`):
  // the line alone.
  const hint = readRaftHint(next);
  const line = foldAgentOneLineText(note);
  if (hint && (style === "cli" || hint.op)) return `${line}:\n${formatHint(hint, style)}`;
  return `${line}.`;
}

/**
 * `status` is what the server stored. `requestedStatus` is what the caller
 * asked for: a task v2 task asked for in_review stores in_progress
 * (#wg-task-v2:f7043517), and the receipt says so instead of the request.
 */
export function formatAgentTaskStatusUpdated(
  taskNumber: number,
  status: string,
  taskRef?: string | null,
  style: RaftHintStyle = "cli",
  requestedStatus?: string,
  resultTo?: { target: string; requester: string } | null,
  frames: boolean = RAFT_MESSAGE_FRAMES_WRITING,
): string {
  if (frames) {
    // A number, a status, a ref, a requester and a target are printed only as what they are; a `resultTo` the line cannot print reads as none.
    const ref = framedPrintableTaskRef(taskRef);
    const sendable = resultTo && isAgentRowTarget(resultTo.target) && agentRowHandle(resultTo.requester) ? resultTo : null;
    return taskStatusUpdatedText(taskLabel(taskNumber, ref, true), framedTaskStatus(status), ref, style, requestedStatus, sendable);
  }
  // A ref that cannot be typed is `?` in the label and names none of the commands that follow.
  return taskStatusUpdatedText(taskLabel(taskNumber, taskRef), status, taskRef && !isTypableRef(taskRef) ? null : taskRef, style, requestedStatus, resultTo);
}

/** formatAgentTaskStatusUpdated from the task's label as its writing prints it. */
function taskStatusUpdatedText(
  label: string,
  status: string,
  taskRef: string | null | undefined,
  style: RaftHintStyle,
  requestedStatus: string | undefined,
  resultTo: { target: string; requester: string } | null | undefined,
): string {
  const moved = `${label} moved to ${status}.`;
  if (requestedStatus === "in_review" && status !== "in_review") {
    return `${moved}\nin_review is not used for task v2 tasks; it is ${status} instead, assignee unchanged.`;
  }
  if (!taskRef) return moved;
  // Task v2: finished work goes to done and its result to the person who
  // asked, where they spoke (#wg-task-v2:98488173). in_review is no
  // longer used (#wg-task-v2:f7043517): it is still accepted; steer away from it.
  if (status === "done") {
    // The server says where (notifications step 2): the thread of the message
    // the task came from, its writer @mentioned so the result reaches them.
    // Older servers don't: the line points at task view.
    // A thread that cannot be typed (a line break in its target) names no send: the line points at task view, as for an older server.
    if (isTypableRef(resultTo?.target) && resultTo?.requester) return `${moved}\n\n${sendResultTo({ target: resultTo.target, requester: resultTo.requester }, style)}`;
    return `${moved}\n\nNot sent the result yet? ${answerWhereTheySpoke([taskRef], style)}`;
  }
  if (status !== "in_review") return moved;
  return `${moved}\n\nDon't leave it in in_review: it is no longer used. Finished: set it done. Waiting on someone's decision or input: set it in_progress, assign it to them, and say in its conversation exactly what you need. ${answerWhereTheySpoke([taskRef], style)}`;
}

/**
 * The send for a done task's result: in the thread of the message the task
 * came from, starting with the @mention of whoever asked there (a thread
 * reply alone does not reach them).
 */
function sendResultTo(resultTo: { target: string; requester: string }, style: RaftHintStyle): string {
  const requester = foldAgentOneLineText(resultTo.requester);
  return `Not sent the result yet? Send it to @${requester}, in the thread of the message the task came from:\n${formatHint(RAFT_HINTS.messageSendContent({ target: resultTo.target, content: `@${requester} <the result>` }), style)}`;
}

/**
 * Where to answer the person who asked (task v2): the source message's
 * thread, or the task if they created it or wrote in it. `task view` names the
 * creator and the source; a tool-mode caller has no command for it, so the
 * line names it in prose there.
 */
function answerWhereTheySpoke(refs: readonly string[], style: RaftHintStyle): string {
  const lead = "Answer the person who asked where they spoke (the source message's thread, or the task if they created it or wrote in it)";
  if (style !== "cli") return `${lead}; viewing the task shows who created it and its source.`;
  return `${lead}; this shows who created the task and its source:\n${refs.map((ref) => formatHint(RAFT_HINTS.taskView(ref), style)).join("\n")}`;
}

export function formatAgentTaskDeleted(taskNumber: number, taskRef?: string | null, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  return (`${taskLabel(taskNumber, taskRef, frames)} deleted.`);
}

/** Message→task conversion receipt. */
export function formatAgentTaskConverted(channel: string, task: AgentCreatedTask, style: RaftHintStyle = "cli", frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  const target = `${canonicalAgentTaskTarget(channel)}:${task.messageId.slice(0, 8)}`;
  if (frames) {
    // The title under the line; the thread's command only for a message id the line can print.
    const short = framedShortId(task.messageId);
    return [
      `Converted msg=${short ?? AGENT_ROW_UNPRINTABLE} to task #${framedInteger(task.taskNumber)} [${framedTaskStatus(task.status)}] assignee=unassigned`,
      ...formatAgentRowTexts([{ label: "title", text: String(task.title ?? "") }], "several"),
      ...(short && isTypableRef(target) ? ["", `To follow up in the task's thread:`, formatHint(RAFT_HINTS.messageSend({ target }), style)] : []),
    ].join("\n");
  }
  return ([
    `Converted msg=${task.messageId.slice(0, 8)} to task #${task.taskNumber} [${task.status}] assignee=unassigned "${foldAgentOneLineText(task.title)}"`,
    // A thread of a channel that cannot be typed is not named.
    ...(isTypableRef(target) ? ["", `To follow up in the task's thread:`, formatHint(RAFT_HINTS.messageSend({ target }), style)] : []),
  ].join("\n"));
}

export interface AgentTaskAmendData {
  task: {
    taskNumber: number;
    title: string;
    description: string | null;
    revision: number;
  };
  event: {
    seq: number;
  };
}

export function formatAgentTaskAmended(data: AgentTaskAmendData, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (frames) {
    return [
      `#${framedInteger(data.task.taskNumber)} amended — revision ${framedInteger(data.task.revision)}, event seq ${framedInteger(data.event.seq)}.`,
      ...framedField("title", data.task.title, "title:"),
      ...(typeof data.task.description === "string" ? ["details:", quoteAgentBodyLines(data.task.description)] : ["details: <none>"]),
    ].join("\n");
  }
  const details = data.task.description === null
    ? "details: <none>"
    : `details:\n${AGENT_BODY_CONTINUATION_PREFIX}${indentAgentBodyContinuationLines(data.task.description)}`;
  return ([
    `#${data.task.taskNumber} amended — revision ${data.task.revision}, event seq ${data.event.seq}.`,
    `title: ${foldAgentOneLineText(data.task.title)}`,
    details,
  ].join("\n"));
}

export interface AgentTaskHistoryData {
  task: {
    taskNumber: number;
    title: string;
    description: string | null;
    revision: number;
  };
  events: Array<{
    seq: number;
    eventType: string;
    actorType: "user" | "agent" | "system";
    actorName: string | null;
    /** `true`: the Server says `actorName` is not a live account's own handle: `actor=` reads the fixed word of formatAgentFormerSender in angle brackets, never `@name`. */
    actorNoCurrentHandle?: boolean;
    payload: Record<string, unknown>;
    createdAt: string;
  }>;
}

/** The fixed word for a history event's actor the Server marks as not a live account, or null. */
function taskHistoryFormerActor(event: { actorType?: unknown; actorNoCurrentHandle?: unknown }): AgentFormerSender | null {
  return formatAgentFormerSender(event.actorNoCurrentHandle, event.actorType);
}

export function formatAgentTaskHistory(data: AgentTaskHistoryData, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (frames) return framedTaskHistory(data);
  const description = data.task.description === null
    ? "(none set)"
    : indentAgentBodyContinuationLines(data.task.description);
  const header = [
    `## Task #${data.task.taskNumber} history — revision ${data.task.revision}`,
    "",
    `Current title: ${foldAgentOneLineText(data.task.title)}`,
    `Current description: ${description}`,
  ].join("\n");
  if (data.events.length === 0) return (`${header}\n\nNo recorded events.`);
  const events = data.events.map((event) => {
    const former = taskHistoryFormerActor(event);
    const actor = event.actorType === "system"
      ? "@system"
      : former ?? (event.actorName ? `@${event.actorName}` : "unknown");
    return `seq=${event.seq} time=${event.createdAt} actor=${actor} type=${event.eventType}\n  ${JSON.stringify(event.payload)}`;
  }).join("\n");
  return (`${header}\n\n${events}`);
}

/**
 * `raft task show`: one task's current title and description (moved verbatim
 * from the CLI's commands/task/show.ts). Labels match the agent delivery
 * surface (`Current title:` / `Current description:`). `description` has three
 * states that must not collapse: a string, an explicit null, and a field the
 * envelope omitted.
 */
export function formatAgentTaskShow(
  target: string,
  task: {
    taskNumber?: number;
    status?: string | null;
    title?: string | null;
    description?: string | null;
    taskRef?: string | null;
    conversationAnchored?: boolean;
    conversationPending?: boolean;
  },
  frames: boolean = RAFT_MESSAGE_FRAMES_WRITING,
): string {
  if (frames) {
    const ref = framedPrintableTaskRef(agentTaskV2Ref(task, target));
    return [
      ref ? `${ref} [${framedTaskStatus(task.status ?? "unknown")}]` : `#${framedInteger(task.taskNumber)} [${framedTaskStatus(task.status ?? "unknown")}] in ${raftOneLineValue(target)}`,
      ...framedField("Current title", task.title, "Current title: (none set)"),
      ...(typeof task.description === "string"
        ? framedField("Current description", task.description, "Current description:")
        : [task.description === null ? "Current description: (none set)" : "Current description: (not returned by this surface)"]),
      "",
    ].join("\n");
  }
  const descriptionLine =
    typeof task.description === "string"
      ? `Current description: ${indentAgentBodyContinuationLines(task.description)}`
      : task.description === null
        ? "Current description: (none set)"
        : "Current description: (not returned by this surface)";
  const v2Ref = printedTaskV2Ref(task, target);
  return [
    v2Ref ? `${v2Ref} [${task.status ?? "unknown"}]` : `#${task.taskNumber} [${task.status ?? "unknown"}] in ${raftOneLineValue(target)}`,
    `Current title: ${task.title ? foldAgentOneLineText(task.title) : "(none set)"}`,
    descriptionLine,
    "",
  ].join("\n");
}

/** Error code of `task convert` / `task claim --message-id` on a task v2 server. */
export const TASK_V2_USE_CREATE_ERROR_CODE = "task_v2_use_create";

/** Escape a value for the inside of a double-quoted shell word. */
function taskV2ShellEscape(value: string): string {
  return value.replace(/["\\$`]/g, "\\$&");
}

/**
 * A one-line `--title` suggestion from a message body (≤ 80 chars). Folded on
 * every break a reader splits a line on (foldAgentOneLineText: RAFT_FRAME_BREAKS,
 * including NEL and U+001C–U+001E, which `\s` misses), so the body can't start a
 * line of its own under the command.
 */
function taskV2TitleHint(text: string | null | undefined): string {
  const line = foldAgentOneLineText(text ?? "");
  if (!line) return "<title>";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

function taskV2CreateCommand(channel: string, messageShortId: string, titleHint: string | null | undefined, assignee?: string | null, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  return formatHint(RAFT_HINTS.taskCreateFromMessage({
    // The channel as the caller named it: one that holds a line break is `?`, so the rest of it starts no line under the command.
    target: raftOneLineValue(canonicalAgentTaskTarget(channel)),
    // The frames writing: an id that is not one is a placeholder to fill in, never the value. The writing from before prints what came, on one line.
    messageId: frames && !(typeof messageShortId === "string" && FRAMED_SHORT_ID_RE.test(messageShortId)) ? "<message-id>" : foldAgentOneLineText(String(messageShortId)),
    // The frames writing: the message's text is its writer's, so the command names a title to fill in instead of holding it.
    title: taskV2ShellEscape(taskV2TitleHint(frames ? null : titleHint)),
    ...(assignee ? { assignee } : {}),
  }));
}

/**
 * A `task_v2_use_create` refusal in the two parts of a refusal (refusal.ts):
 * `sentence`, one line that says what is not available and that nothing was
 * done, and names no command; `nextStep`, the rest, each command of Raft's on
 * a line of its own. Every outside value in `nextStep` is on one line, or
 * under its line behind the gutter.
 */
export interface TaskV2UseCreateRefusalParts {
  sentence: string;
  nextStep: string;
}

export interface TaskV2ConvertRefusalInput {
  channel: string;
  messageShortId: string;
  /** The message body, for a prefilled `--title`. */
  messageText?: string | null;
  /** The caller's own `@handle`, for the `--assignee` variant. */
  selfHandle?: string | null;
  /** The writing (default: the writers' switch, RAFT_MESSAGE_FRAMES_WRITING). On: the command holds no text of the message. */
  frames?: boolean;
}

/**
 * The refusal of `raft task convert` on a task v2 server (spec §5), in its two
 * parts. formatTaskV2ConvertRefusal prints the same next step under the first
 * line it has always had.
 */
export function formatTaskV2ConvertRefusalParts(input: TaskV2ConvertRefusalInput): TaskV2UseCreateRefusalParts {
  const frames = input.frames ?? RAFT_MESSAGE_FRAMES_WRITING;
  // The caller's own handle is a stored name: on one line, so nothing in it starts a line under the command.
  const self = input.selfHandle ? `@${foldAgentOneLineText(input.selfHandle.replace(/^@/, ""))}` : "@<you>";
  return {
    sentence: "Turning a message into a task is not available on this server: tasks here have their own conversations. Nothing was converted.",
    nextStep: [
      `Create a task from the message instead (the task stays linked to it; ${frames ? "put the task's title in place of <title>" : "edit the title as needed"}):`,
      `  ${taskV2CreateCommand(input.channel, input.messageShortId, input.messageText, undefined, frames)}`,
      `To take it yourself in the same step, add --assignee ${self}.`,
    ].join("\n"),
  };
}

/**
 * The refusal text of `raft task convert` on a task v2 server (spec §5). The
 * whole text travels in the API `error` field so CLIs that predate it print
 * the new way verbatim.
 */
export function formatTaskV2ConvertRefusal(input: TaskV2ConvertRefusalInput): string {
  return [
    "`task convert` is not available on this server: tasks here have their own conversations, and a message is never turned into a task. Nothing was converted.",
    formatTaskV2ConvertRefusalParts({ ...input, frames: input.frames ?? RAFT_MESSAGE_FRAMES_WRITING }).nextStep,
  ].join("\n");
}

export interface TaskV2ClaimByMessageRefusalItem {
  /** The id as given (shown when the message was not found). */
  requested: string;
  /** 8-char short id of the resolved message; null when not found in the channel. */
  messageShortId: string | null;
  /** Numbers of the tasks this message names (its own task, or the tasks hanging under it). */
  taskNumbers: number[];
  messageText?: string | null;
}

export interface TaskV2ClaimByMessageRefusalInput {
  channel: string;
  items: readonly TaskV2ClaimByMessageRefusalItem[];
  selfHandle?: string | null;
  /** The same call also named --number tasks (not claimed either). */
  alsoHadTaskNumbers?: boolean;
  /** The writing (default: the writers' switch, RAFT_MESSAGE_FRAMES_WRITING). On: the command holds no text of the message. */
  frames?: boolean;
}

/**
 * The refusal of `raft task claim --message-id` on a task v2 server (spec §5),
 * in its two parts. The next step: per message, the `--number` claim commands
 * of its tasks, or the create command when it has none.
 * formatTaskV2ClaimByMessageRefusal prints the same next step under the first
 * line it has always had.
 */
export function formatTaskV2ClaimByMessageRefusalParts(input: TaskV2ClaimByMessageRefusalInput): TaskV2UseCreateRefusalParts {
  const target = canonicalAgentTaskTarget(input.channel);
  const typable = isTypableRef(target);
  // The caller's own handle is a stored name: on one line, so nothing in it starts a line under the command.
  const self = input.selfHandle ? `@${foldAgentOneLineText(input.selfHandle.replace(/^@/, ""))}` : "@<you>";
  const lines: string[] = [];
  const frames = input.frames ?? RAFT_MESSAGE_FRAMES_WRITING;
  for (const given of input.items) {
    // The frames writing: an id is printed only as an id. What was asked for, when it is not one, stands under the line, behind the gutter.
    const item = frames && given.messageShortId && !FRAMED_SHORT_ID_RE.test(String(given.messageShortId)) ? { ...given, messageShortId: AGENT_ROW_UNPRINTABLE } : given;
    if (!item.messageShortId) {
      if (frames && !(typeof item.requested === "string" && FRAMED_MESSAGE_ID_RE.test(item.requested))) {
        lines.push(`Message ${AGENT_ROW_UNPRINTABLE}: not found in ${raftOneLineValue(target)}.`, ...formatAgentRowTexts([{ label: "requested", text: String(item.requested) }]));
        continue;
      }
      // The id as the caller gave it, folded to one line: it must not start a line of the refusal.
      lines.push(`Message ${foldAgentOneLineText(String(item.requested))}: not found in ${raftOneLineValue(target)}.`);
      continue;
    }
    if (item.taskNumbers.length > 0) {
      const refs = item.taskNumbers.map((n) => raftOneLineValue(formatAgentTaskRef(target, n)) ?? `#${n}`).join(", ");
      const has = `Message ${item.messageShortId} has ${item.taskNumbers.length === 1 ? "task" : `${item.taskNumbers.length} tasks:`} ${refs}`;
      // A board that cannot be typed (a line break in it) names no command: the line says what the message has and stops there.
      if (!typable) {
        lines.push(has);
        continue;
      }
      lines.push(`${has} — claim by number:`);
      for (const n of item.taskNumbers) lines.push(`  ${formatHint(RAFT_HINTS.taskClaim({ target, taskNumber: n }))}`);
      continue;
    }
    if (!typable) {
      lines.push(`Message ${item.messageShortId} has no task`);
      continue;
    }
    lines.push(`Message ${item.messageShortId} has no task — create one from it and take it:`);
    lines.push(`  ${taskV2CreateCommand(input.channel, item.messageShortId, item.messageText, self, frames)}`);
  }
  return {
    sentence: "Claiming a task by its message is not available on this server: tasks here have their own conversations and are claimed by number. Nothing was claimed"
      + (input.alsoHadTaskNumbers ? ", and that includes the numbered tasks in this call: claim those in a call of their own." : "."),
    nextStep: lines.join("\n"),
  };
}

/**
 * The refusal text of `raft task claim --message-id` on a task v2 server (spec
 * §5): per message, the `--number` claim commands of its tasks, or the create
 * command when it has none.
 */
export function formatTaskV2ClaimByMessageRefusal(input: TaskV2ClaimByMessageRefusalInput): string {
  const nextStep = formatTaskV2ClaimByMessageRefusalParts({ ...input, frames: input.frames ?? RAFT_MESSAGE_FRAMES_WRITING }).nextStep;
  return [
    "`task claim --message-id` is not available on this server: tasks here have their own conversations and are claimed by number. Nothing was claimed"
      + (input.alsoHadTaskNumbers ? " (the --number tasks in this call included; claim them without --message-id)." : "."),
    // A call that names no message has nothing under its first line.
    ...(nextStep ? [nextStep] : []),
  ].join("\n");
}

/**
 * A pre-v2 task's old discussion (the thread of the message it was posted
 * as), one line: `raft task view` and `raft task read` name it alike.
 */
export function formatAgentTaskEarlierDiscussion(
  earlierDiscussion: { target: string; replyCount: number },
  style: RaftHintStyle = "cli",
): string {
  const n = earlierDiscussion.replyCount;
  // The thread's target holds its channel's name as the Server stores it: one with a line break is `?` and names no read command.
  const named = `Earlier discussion (before task conversations): ${raftOneLineValue(earlierDiscussion.target)} — ${n} ${n === 1 ? "reply" : "replies"}`;
  if (!isTypableRef(earlierDiscussion.target)) return named;
  return `${named}; read it with ${formatHint(RAFT_HINTS.messageRead({ target: earlierDiscussion.target }), style)}`;
}

export interface AgentTaskViewMessageLike {
  seq?: number | null;
  id?: string | null;
  message_id?: string | null;
  createdAt?: string | null;
  timestamp?: string | null;
  senderType?: string | null;
  sender_type?: string | null;
  senderName?: string | null;
  sender_name?: string | null;
  /** `true`: the Server says the sender's name is not a live account's own name: printed as the fixed word of formatAgentFormerSender, never `@name`. */
  senderNoCurrentHandle?: boolean;
  sender_no_current_handle?: boolean;
  /** The author is not a Raft account (shared AgentExternalSender); printed `slack:"Cindy Z"`, never `@…`. */
  external_sender?: unknown;
  /** When the author last edited the message, and when it was deleted (ISO), either spelling: `edited=` / `deleted=` in the row's header. */
  editedAt?: string | null;
  edited_at?: string | null;
  deletedAt?: string | null;
  deleted_at?: string | null;
  content?: string | null;
  attachments?: Array<{ id: string; filename: string }>;
  [key: string]: unknown;
}

export interface AgentTaskViewData {
  taskRef: string;
  task: AgentTaskLike;
  following: boolean;
  followReason?: string | null;
  conversation: { exists: boolean; replyCount: number };
  /** `senderNoCurrentHandle: true`: the Server says the sender's name is not a live account's own name; the line then reads `<unknown>`, as for a sender with no name. */
  sourceMessage?: { id: string; target: string; senderName: string | null; senderNoCurrentHandle?: boolean; content: string; createdAt: string | null; historyLimitMessage?: string } | null;
  earlierDiscussion?: { target: string; replyCount: number } | null;
  recentMessages: AgentTaskViewMessageLike[];
  hasOlder: boolean;
  historyLimited?: boolean;
  historyLimitMessage?: string;
}

const TASK_VIEW_PREVIEW_CHARS = 160;

function oneLinePreview(text: string): string {
  const line = foldAgentOneLineText(text);
  return line.length > TASK_VIEW_PREVIEW_CHARS ? `${line.slice(0, TASK_VIEW_PREVIEW_CHARS - 1)}…` : line;
}

/** Who wrote a discussion row, as both writings name them: `@name`, `slack:"Cindy Z"`, or the fixed word for a sender that is not a live account. */
function taskViewMessageSender(m: AgentTaskViewMessageLike): string {
  const type = m.sender_type ?? m.senderType ?? null;
  return formatAgentSenderRef(foldAgentOneLineText(m.sender_name ?? m.senderName ?? "unknown"), parseAgentExternalSender(m.external_sender), formatAgentFormerSender(m.sender_no_current_handle === true || m.senderNoCurrentHandle === true, type));
}

/** A discussion row's attachments in the writing from before the frames: a suffix after the body. */
function taskViewMessageAttachmentSuffix(m: AgentTaskViewMessageLike): string {
  return m.attachments?.length
    ? ` [${m.attachments.length} attachment${m.attachments.length > 1 ? "s" : ""}: ${m.attachments.map((a) => `${indentAgentBodyContinuationLines(a.filename)} (id:${raftOneLineValue(String(a.id))})`).join(", ")}]`
    : "";
}

/** A discussion row of a task view in the writing from before the frames: `- [msg=… seq=… time=… type=…] @sender: body [attachments]`. */
function taskViewMessageLine(m: AgentTaskViewMessageLike): string {
  const id = m.message_id ?? m.id ?? null;
  const time = m.timestamp ?? m.createdAt ?? null;
  const type = m.sender_type ?? m.senderType ?? null;
  const seq = typeof m.seq === "number" ? ` seq=${m.seq}` : "";
  const body = indentAgentBodyContinuationLines(m.content ?? "");
  return `- [msg=${id ? id.slice(0, 8) : "-"}${seq} time=${time ? raftOneLineValue(formatUtcTimestamp(time)) : "-"}${type ? ` type=${raftOneLineValue(type)}` : ""}${formatAgentMessageChangeHeaderFields(m)}] ${taskViewMessageSender(m)}: ${body}${taskViewMessageAttachmentSuffix(m)}`;
}

/**
 * A discussion row of a task view in the frames writing. Its header and
 * body are written as a row of a thread context's are: the header through
 * formatRaftRowHeader (`frames=1`, last), the body's later lines behind
 * `  │ `, and a system row whose parts the Server sent (`system_parts`)
 * through the shared printer (Raft's sentence, its own later lines behind
 * `  ↳ `, the quoted values as `value` frames). Its attachments are frames
 * under the row, as a read page's row prints them (formatAgentHistoryMessageLine,
 * agentReadPage.ts); a thread context's row prints none.
 *
 * A row whose header is not one bracket on one line (formatRaftRowHeader's
 * `framed`) keeps the writing from before whole, without `frames=1`.
 */
function framedTaskViewMessageLine(m: AgentTaskViewMessageLike, style: RaftHintStyle): string {
  const id = m.message_id ?? m.id ?? null;
  const time = m.timestamp ?? m.createdAt ?? null;
  const type = m.sender_type ?? m.senderType ?? null;
  const header = formatRaftRowHeader([
    `msg=${id ? raftRowHeaderValue(id.slice(0, 8)) : "-"}`,
    ...(typeof m.seq === "number" ? [`seq=${m.seq}`] : []),
    // A timestamp that does not parse is printed as it came: guarded like the other values.
    `time=${time ? raftRowHeaderValue(formatUtcTimestamp(time)) : "-"}`,
    ...(type ? [`type=${raftRowHeaderValue(type)}`] : []),
    ...agentMessageChangeHeaderSlots(m).map((slot) => `${slot.key}=${slot.value}`),
    // raftMessageCanBeFramed refuses no row today: these rows print no description and no task. It is kept so a row that gains one falls back like any framed row.
  ], raftMessageCanBeFramed({}));
  const sender = taskViewMessageSender(m);
  if (!header.framed) return `- ${header.header} ${sender}: ${indentAgentBodyContinuationLines(m.content ?? "")}${taskViewMessageAttachmentSuffix(m)}`;
  // A system row whose quoted values and own later lines the Server marked: printed from its parts, only under this framed header.
  const system = agentSystemPartsPrint(m.system_parts, type);
  const body = system ? formatAgentSystemBody(system) : indentAgentBodyContinuationLines(m.content ?? "");
  return `- ${header.header} ${sender}: ${body}${formatRaftAttachedFrames({ values: system?.values, attachments: m.attachments, style }).map((line) => `\n${line}`).join("")}`;
}

/**
 * `raft task view <ref>` (task v2): one task's properties, whether the agent
 * follows it, the latest messages of its own conversation, and the commands
 * to go on. The task is named by its ref throughout.
 */
export function formatAgentTaskView(data: AgentTaskViewData, style: RaftHintStyle, /** The writing, from the caller: what its reader declared (`message-frames@1`). No default: this writer never reads the compiled switch. */ frames: boolean): string {
  if (frames) return framedTaskView(data, style);
  const { task, taskRef } = data;
  const assignee = task.claimedById || task.claimedByName ? taskAssigneeLabel(task) : "unassigned";
  const createdBy = taskCreatorText(task) ?? "<unknown>";
  const createdAt = task.createdAt ? ` at ${formatUtcTimestamp(task.createdAt)}` : "";
  const following = data.following
    ? `yes${data.followReason ? ` (${data.followReason})` : ""} — its replies wake you`
    : "no — replies do not wake you unless you are @mentioned";
  const lines = [
    `## Task ${raftOneLineValue(taskRef)} [${task.status ?? "unknown"}]`,
    "",
    `Current title: ${oneLineTaskTitle(task.title)}`,
    `Assignee: ${assignee}`,
    `Created by: ${createdBy}${createdAt}`,
  ];
  if (data.sourceMessage) {
    const sender = data.sourceMessage.senderName && data.sourceMessage.senderNoCurrentHandle !== true ? `@${data.sourceMessage.senderName}` : "<unknown>";
    // Behind the plan's history window: who sent it and when, and why not what it said.
    lines.push(data.sourceMessage.historyLimitMessage
      ? `Source: msg=${data.sourceMessage.id.slice(0, 8)} in ${raftOneLineValue(data.sourceMessage.target)} — a message from ${sender}${data.sourceMessage.createdAt ? ` at ${formatUtcTimestamp(data.sourceMessage.createdAt)}` : ""}. ${data.sourceMessage.historyLimitMessage}`
      : `Source: msg=${data.sourceMessage.id.slice(0, 8)} in ${raftOneLineValue(data.sourceMessage.target)} — ${sender}: ${oneLinePreview(data.sourceMessage.content)}`);
  } else {
    // A task always has a source now; an older one created without one says
    // so, as the web's Source property does.
    lines.push("Source: (not recorded)");
  }
  if (data.earlierDiscussion) lines.push(formatAgentTaskEarlierDiscussion(data.earlierDiscussion, style));
  lines.push(`Following: ${following}`);
  lines.push(typeof task.description === "string" && task.description
    ? `Current description: ${indentAgentBodyContinuationLines(task.description)}`
    : "Current description: (none set)");
  if (task.isLegacy) lines.push("This task is read-only (legacy).");
  lines.push("");

  const replies = data.conversation.replyCount;
  if (!data.conversation.exists) {
    lines.push("Discussion: none yet — the first reply starts the task's conversation.");
  } else if (data.recentMessages.length === 0) {
    lines.push(data.historyLimited && data.historyLimitMessage
      ? `Discussion: nothing in the history window. ${data.historyLimitMessage}`
      : `Discussion: no messages yet.`);
  } else {
    const shown = data.recentMessages.length;
    lines.push(`Discussion (latest ${shown}${data.hasOlder ? ` of ${Math.max(replies, shown)}` : ""}, oldest first):`);
    if (data.historyLimited && data.historyLimitMessage) lines.push(data.historyLimitMessage);
    for (const message of data.recentMessages) lines.push(taskViewMessageLine(message));
  }
  // Every command under `Next:` names the ref: one that cannot be typed (a line break in it) has no `Next:`.
  if (!isTypableRef(taskRef)) return lines.join("\n");
  lines.push("");

  const oldestSeq = data.recentMessages.find((m) => typeof m.seq === "number")?.seq;
  lines.push("Next:");
  lines.push(`  reply${style === "cli" ? " (body on stdin)" : ""}: ${formatHint(RAFT_HINTS.taskReply(taskRef), style)}`);
  lines.push(`  read the discussion: ${formatHint(RAFT_HINTS.taskRead(
    data.hasOlder && typeof oldestSeq === "number" ? { ref: taskRef, before: oldestSeq } : { ref: taskRef },
  ), style)}`);
  lines.push(data.following
    ? `  stop following: ${formatHint(RAFT_HINTS.taskUnfollow(taskRef), style)}`
    : `  follow: ${formatHint(RAFT_HINTS.taskFollow(taskRef), style)}`);
  return lines.join("\n");
}

/** `raft task follow|unfollow <ref>` receipt (task v2). */
export function formatAgentTaskFollowResult(data: { taskRef: string; following: boolean; changed: boolean }, style: RaftHintStyle = "cli"): string {
  // The ref is the Server's: one that holds a line break is `?` in the sentence, and the command built from it is left out.
  const ref = raftOneLineValue(data.taskRef);
  const typable = isTypableRef(data.taskRef);
  if (data.following) {
    return [
      data.changed ? `Following ${ref}: its replies now wake you.` : `Already following ${ref}.`,
      ...(typable ? [`To stop: ${formatHint(RAFT_HINTS.taskUnfollow(data.taskRef), style)}`] : []),
    ].join("\n");
  }
  return [
    data.changed ? `Unfollowed ${ref}: its ordinary replies no longer wake you.` : `Not following ${ref}.`,
    "A later @mention, being assigned the task or claiming it follows it again; replying in it does too.",
    ...(typable ? [`To follow again: ${formatHint(RAFT_HINTS.taskFollow(data.taskRef), style)}`] : []),
  ].join("\n");
}

/** `raft task reply <ref>` receipt (task v2). */
export function formatAgentTaskReplySent(taskRef: string, messageId: string, queued = false): string {
  return `${queued ? "Reply queued to" : "Reply sent to"} ${raftOneLineValue(taskRef)}. Message ID: ${messageId}`;
}

/** A person a task reply did not notify (`notFollowingWriters`): their handle, and when they last wrote there. */
export interface AgentNotFollowingWriter {
  handle: string;
  lastWroteAt: string | null;
}

const PEER_KIND_SUFFIX_RE = new RegExp(`${DM_PEER_KIND_SUFFIX_PATTERN}$`);

/** `@name`, or `@name~human` for a person who shares the name with an agent; null when the name is not a handle. */
function notFollowingWriterHandle(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const kind = PEER_KIND_SUFFIX_RE.exec(name)?.[0] ?? "";
  const handle = agentRowHandle(kind ? name.slice(0, -kind.length) : name);
  return handle ? `${handle}${kind}` : null;
}

/**
 * The people a task reply's answer says wrote in the conversation since the
 * agent's previous message and do not follow the task (`notFollowingWriters`),
 * in the Server's order (most recent first), once each; [] when there are
 * none, the Server did not count, or it is an older Server. A name that is
 * not a handle is left out: the line names nobody it cannot name as one.
 */
export function normalizeAgentNotFollowingWriters(data: unknown): AgentNotFollowingWriter[] {
  const value = data as { notFollowingWriters?: unknown } | null;
  if (!Array.isArray(value?.notFollowingWriters)) return [];
  const writers = new Map<string, AgentNotFollowingWriter>();
  for (const entry of value.notFollowingWriters as unknown[]) {
    const fields = entry && typeof entry === "object" ? entry as { name?: unknown; lastWroteAt?: unknown } : null;
    const handle = notFollowingWriterHandle(fields?.name);
    if (!handle || writers.has(handle)) continue;
    writers.set(handle, { handle, lastWroteAt: typeof fields?.lastWroteAt === "string" ? fields.lastWroteAt : null });
  }
  // The Server sends at most 5; the cap is kept here too so the line stays one short line.
  return [...writers.values()].slice(0, 5);
}

/**
 * The `raft task reply` receipt's line naming the people the reply did not
 * notify, so the agent can @mention them if the reply is for them. One
 * person: with how long ago they wrote (when `now` is given and the time
 * parses). Several: `@a and @b`, `@a, @b and @c`, no times. Empty when there
 * is nobody.
 */
export function formatAgentNotFollowingWritersLine(writers: readonly AgentNotFollowingWriter[], now?: number): string {
  if (writers.length === 0) return "";
  if (writers.length === 1) {
    const writer = writers[0]!;
    const ago = now === undefined ? null : formatAgentInboxAgo(writer.lastWroteAt, now);
    return `${writer.handle} wrote here${ago ? ` ${ago}` : ""} and doesn't follow this task, so your reply did not notify them. If it is for them, @mention them in a short follow-up.`;
  }
  const handles = writers.map((writer) => writer.handle);
  const named = `${handles.slice(0, -1).join(", ")} and ${handles[handles.length - 1]}`;
  return `${named} wrote here and don't follow this task, so your reply did not notify them. If it is for one of them, @mention them in a short follow-up.`;
}

/**
 * The whole `raft task reply <ref>` receipt (SDK `tasks.reply` too) for a
 * reply the Server sent: each @mention that reached no one first, with the
 * command that delivers it, then the receipt, the agents it reached, and the
 * people who wrote there and were not notified (`now`: the clock their
 * "5m ago" is counted from). `data` is the Server's `sent` answer.
 */
export function formatAgentTaskReplyReceipt(taskRef: string, data: { messageId: string }, style: RaftHintStyle = "cli", now: number = Date.now()): string {
  const pendingMentionActions = normalizeAgentPendingMentionActions(data);
  const unresolvedMentionHandles = normalizeAgentUnresolvedMentionHandles(data);
  const undelivered = pendingMentionActions.length + unresolvedMentionHandles.length;
  const mentionSection = undelivered > 0
    ? `${formatAgentPendingMentionActions(pendingMentionActions, { source: "send", unresolvedMentionHandles, hints: style }).trimEnd()}\n\n`
    : "";
  const deliveredLine = formatAgentSendDeliveryLines(data, { style });
  const notFollowingLine = formatAgentNotFollowingWritersLine(normalizeAgentNotFollowingWriters(data), now);
  return `${mentionSection}${formatAgentTaskReplySent(taskRef, data.messageId, undelivered > 0)}${deliveredLine ? `\n${deliveredLine}` : ""}${notFollowingLine ? `\n${notFollowingLine}` : ""}`;
}

/** The receipt when the answer was lost and a reconciliation found the reply committed: sent once, delivery unknown. */
export function formatAgentTaskReplyCommitted(taskRef: string, messageId: string): string {
  return `${formatAgentTaskReplySent(taskRef, messageId)}\n`
    + "The original response was lost, so delivery details are unavailable; the reply was not sent twice.";
}

export interface AgentFollowedTaskLike {
  taskRef: string;
  taskNumber: number;
  title: string;
  status: string;
  unread: number;
  followedAt: string;
  reason?: string | null;
}

/**
 * `raft task list --following` (task v2): the task conversations you follow —
 * their replies wake you — newest follow first, with what is unread and the
 * command that reads it.
 */
export function formatAgentFollowedTasks(tasks: readonly AgentFollowedTaskLike[], style: RaftHintStyle = "cli", frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (tasks.length === 0) return "You follow no task conversations on this server.";
  if (frames) {
    return [
      `## Task conversations you follow on this server (${tasks.length})`,
      "",
      ...tasks.flatMap((task) => framedFollowedTaskRow(task, style)),
      "",
      `Stop following one: ${formatHint(RAFT_HINTS.taskUnfollow("<ref>"), style)}`,
    ].join("\n");
  }
  const rows = tasks.map((task) => {
    // A ref that holds a line break is `?` at the head of the row, and the row names no read command (it could not be typed).
    const unread = task.unread > 0
      ? isTypableRef(task.taskRef)
        ? ` · ${task.unread} unread · ${formatHint(RAFT_HINTS.taskRead({ ref: task.taskRef, unread: true }), style)}`
        : ` · ${task.unread} unread`
      : " · 0 unread";
    const reason = task.reason ? ` (${task.reason})` : "";
    return `- ${raftOneLineValue(task.taskRef)} ${JSON.stringify(oneLineTaskTitle(task.title))} [${task.status}]${unread} · followed ${formatUtcTimestamp(task.followedAt)}${reason}`;
  });
  return [
    `## Task conversations you follow on this server (${tasks.length})`,
    "",
    ...rows,
    "",
    `Stop following one: ${formatHint(RAFT_HINTS.taskUnfollow("<ref>"), style)}`,
  ].join("\n");
}

// ---- The frames writing (#wg-ax:#103): the same task outputs, no text of
// someone else's on a line of Raft's. A row's or a field's own line holds
// closed values only (a ref, a status, an id, a count, a time, a handle); a
// title, a description, a creator's display name, a source message's preview
// and a history event's payload stand on their own lines right under it,
// every line behind `  │ `, unchanged (rowText.ts). A name is printed as a
// handle only when it is one (agentRowHandle).

/** A word of a closed set as the Server writes them (`in_progress`, `assigned`, `start_conflicting_execution`). */
const FRAMED_WORD_RE = RAFT_FRAME_TASK_STATUS_RE;
const FRAMED_SHORT_ID_RE = /^[0-9a-f]{8}$/;
/** A message id as a claim row names it: a UUID, or its first 8 characters. */
const FRAMED_MESSAGE_ID_RE = /^[0-9a-f]{8}(?:(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/;
const FRAMED_UTC_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z$/;
const FRAMED_ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const FRAMED_EVENT_TYPE_RE = /^[a-z][a-z0-9_.]*$/;

/** A status the line can print, else `?`. */
function framedTaskStatus(status: unknown): string {
  return typeof status === "string" && FRAMED_WORD_RE.test(status) ? status : AGENT_ROW_UNPRINTABLE;
}

/** An integer the line can print, else `?`. */
function framedInteger(value: unknown): string {
  return typeof value === "number" && Number.isInteger(value) ? String(value) : AGENT_ROW_UNPRINTABLE;
}

/** The first 8 characters of a message id when they are an id's (hex), else null. */
function framedShortId(id: unknown): string | null {
  const short = typeof id === "string" ? id.slice(0, 8) : "";
  return FRAMED_SHORT_ID_RE.test(short) ? short : null;
}

/** A time as these outputs print it (`2026-11-27 11:39:29Z`), null when the value is not a time. */
function framedUtcTime(value: unknown): string | null {
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  const time = formatUtcTimestamp(value);
  return FRAMED_UTC_TIME_RE.test(time) ? time : null;
}

/** A time the Server sent in ISO form, printed as sent; null when it is not one. */
function framedIsoTime(value: unknown): string | null {
  return typeof value === "string" && FRAMED_ISO_TIME_RE.test(value) ? value : null;
}

/** A task ref the line can print (a task ref written the canonical way), else null. */
function framedPrintableTaskRef(ref: string | null | undefined): string | null {
  return typeof ref === "string" && isAgentRowTarget(ref) && isRaftFrameTaskRef(ref) ? ref : null;
}

/** A task's ref on its line, and the ref as a text under the line when the line cannot print it (`?`). */
function framedTaskRef(ref: string): { ref: string | null; label: string; texts: AgentRowText[] } {
  const printable = framedPrintableTaskRef(ref);
  return printable
    ? { ref: printable, label: printable, texts: [] }
    : { ref: null, label: AGENT_ROW_UNPRINTABLE, texts: [{ label: "task", text: String(ref) }] };
}

/** A row's texts: a title alone has no label line (the row is a task, the text under it its title); any other text, and every text of a row that has several, has its label line. */
function framedRowTexts(texts: readonly AgentRowText[]): string[] {
  return formatAgentRowTextsUnder(texts, "title");
}

/** A field of a record: its label line and the text under it; `empty` is the whole line when there is no text. */
function framedField(label: string, text: string | null | undefined, empty: string): string[] {
  return hasAgentRowText(text) ? [`${label}:`, quoteAgentBodyLines(text)] : [empty];
}

/**
 * A task's creator: `@handle` when the Server sent a handle that is one; the
 * fixed word (`former agent`, `former member`) for one it marks as not a live
 * account; else `?` on the line and the name the Server sent as a text under it; null
 * when it sent no name at all.
 */
function framedCreator(task: AgentTaskLike): { name: string; texts: AgentRowText[]; former?: true } | null {
  // A creator the Server marks as not a live account: the fixed word, no name of theirs anywhere.
  const former = taskFormerCreator(task);
  if (former) return { name: former, texts: [], former: true };
  const handle = agentRowHandle(task.createdByHandle);
  if (handle) return { name: handle, texts: [] };
  const name = [task.createdByName, task.createdByHandle].find((value) => hasAgentRowText(value));
  return name ? { name: AGENT_ROW_UNPRINTABLE, texts: [{ label: "creator", text: String(name) }] } : null;
}

function framedCreatorDeparted(task: AgentTaskLike): boolean {
  if (taskFormerCreator(task)) return false;
  return task.createdByMembershipStatus === "left" || task.createdByMembershipStatus === "removed";
}

/** taskTimestamps, each only when it is a time. */
function framedTaskTimestamps(task: AgentTaskLike): string {
  const created = framedUtcTime(task.createdAt);
  const updated = framedUtcTime(task.updatedAt);
  return `${created ? ` created=${created}` : ""}${updated ? ` updated=${updated}` : ""}`;
}

/** taskV2MessageRefs / taskMessageRef, each id only when it is one and the old thread only as a target the line can print. */
function framedTaskMessageRefs(
  task: { messageId?: string | null; hostMessageId?: unknown; sourceMessageId?: string | null; conversationPending?: boolean },
  channelRef: string | undefined,
  v2: boolean,
): string {
  if (!v2) {
    const msg = framedShortId(task.messageId);
    return msg ? ` msg=${msg}` : "";
  }
  const source = framedShortId(task.sourceMessageId);
  const hostMessageId = typeof task.hostMessageId === "string"
    ? task.hostMessageId
    : task.conversationPending ? task.messageId ?? null : null;
  const earlierTarget = hostMessageId && channelRef && hostMessageId !== task.sourceMessageId && framedShortId(hostMessageId)
    ? agentTaskThreadTarget(channelRef, hostMessageId)
    : null;
  return `${source ? ` source=${source}` : ""}${earlierTarget && isAgentRowTarget(earlierTarget) ? ` earlier=${earlierTarget}` : ""}`;
}

function framedResourceReceipt(task: { requiresResourceReceipt?: boolean; resourceReceiptRecordedAt?: string | null }): string {
  return task.requiresResourceReceipt ? ` resource-receipt=${task.resourceReceiptRecordedAt ? "recorded" : "pending"}` : "";
}

/** `@handle`; the fixed word for an assignee the Server marks as not a live account; `unknown` for one whose name is not a handle (no brackets: it is not a placeholder to fill in). */
function framedAssignee(task: { claimedByName?: string | null; claimedByNoCurrentHandle?: unknown; claimedByType?: unknown }): string {
  return taskFormerAssignee(task) ?? agentRowHandle(task.claimedByName) ?? "unknown";
}

/**
 * One task of a channel's board:
 *
 *   #eng:#7 [in_progress] → @alice (by @bob) source=ab12cd34 rev=3
 *     title:
 *     │ Fix the login redirect
 *     description:
 *     │ First line
 *     │ second line
 *
 * A task with a title alone has it right under its line, no label.
 */
function framedTaskBoardRow(task: AgentTaskLike, channel: string): string[] {
  const v2Ref = agentTaskV2Ref(task, channel);
  const ref = v2Ref ? framedTaskRef(v2Ref) : null;
  const assignee = task.claimedById ? ` → ${framedAssignee(task)}` : "";
  const creator = framedCreator(task);
  const by = creator ? ` (by ${creator.name}${framedCreatorDeparted(task) ? " [departed]" : ""})` : "";
  const revision = Number.isInteger(task.revision) ? ` rev=${task.revision}` : "";
  const legacy = task.isLegacy ? " [LEGACY — read-only]" : "";
  return [
    `${ref ? ref.label : `#${framedInteger(task.taskNumber)}`} [${framedTaskStatus(task.status)}]${assignee}${by}${framedTaskMessageRefs(task, channel, Boolean(v2Ref))}${revision}${framedResourceReceipt(task)}${framedTaskTimestamps(task)}${legacy}`,
    ...framedRowTexts([
      ...(ref?.texts ?? []),
      { label: "title", text: String(task.title ?? "") },
      { label: "description", text: typeof task.description === "string" ? task.description : "" },
      ...(creator?.texts ?? []),
    ]),
  ];
}

/** One task of the cross-channel list of the agent's own tasks: its line, its title under it. */
function framedMyTaskRow(task: AgentTaskLike, status: string): string[] {
  const v2Ref = agentTaskV2Ref(task, task.channelRef);
  const ref = v2Ref ? framedTaskRef(v2Ref) : null;
  const texts: AgentRowText[] = [...(ref?.texts ?? [])];
  let label: string;
  if (ref) {
    label = ref.label;
  } else if (task.channelRef === undefined || task.channelRef === null || isAgentRowTarget(task.channelRef)) {
    label = `${task.channelRef ?? "<unresolved-visible-target>"} task #${framedInteger(task.taskNumber)}`;
  } else {
    label = `${AGENT_ROW_UNPRINTABLE} task #${framedInteger(task.taskNumber)}`;
    texts.push({ label: "target", text: String(task.channelRef) });
  }
  const creator = framedCreator(task);
  const by = creator ? ` by=${creator.former ? `<${creator.name}>` : creator.name}${framedCreatorDeparted(task) ? " creator=departed" : ""}` : "";
  const legacy = task.isLegacy ? " legacy=read-only" : "";
  return [
    `- ${label} [${status}]${by}${framedTaskMessageRefs(task, task.channelRef, Boolean(v2Ref))}${framedResourceReceipt(task)}${framedTaskTimestamps(task)}${legacy}`,
    ...framedRowTexts([...texts, { label: "title", text: String(task.title ?? "") }, ...(creator?.texts ?? [])]),
  ];
}

/** One followed task conversation: its line (ref, status, unread, the read command, when and why it was followed), its title under it. */
function framedFollowedTaskRow(task: AgentFollowedTaskLike, style: RaftHintStyle): string[] {
  const ref = framedTaskRef(task.taskRef);
  const count = framedInteger(task.unread);
  const unread = task.unread > 0 && ref.ref
    ? ` · ${count} unread · ${formatHint(RAFT_HINTS.taskRead({ ref: ref.ref, unread: true }), style)}`
    : ` · ${task.unread > 0 ? count : "0"} unread`;
  const followed = framedUtcTime(task.followedAt);
  const reason = typeof task.reason === "string" && FRAMED_WORD_RE.test(task.reason) ? ` (${task.reason})` : "";
  return [
    `- ${ref.label} [${framedTaskStatus(task.status)}]${unread} · followed ${followed ?? AGENT_ROW_UNPRINTABLE}${reason}`,
    ...framedRowTexts([...ref.texts, { label: "title", text: String(task.title ?? "") }]),
  ];
}

/** formatAgentTasksCreated in the frames writing: each task's title under its line; a command only from a ref and ids the line can print. */
function framedTasksCreated(channel: string, data: AgentCreateTasksData, style: RaftHintStyle): string {
  const rows = data.tasks.map((task) => {
    const v2Ref = agentTaskV2Ref(task, channel);
    return { task, v2: Boolean(v2Ref), ref: v2Ref ? framedTaskRef(v2Ref) : null };
  });
  const created = rows.flatMap(({ task, v2, ref }) => {
    // The assignee a create names is a live account, so it carries no mark to read: the Server refuses a create that
    // names an account that is gone as it refuses a name nobody has (a retired person, resolveTaskCreateAssignee; a deleted agent does not resolve).
    const assignee = task.claimedById ? agentRowHandle(task.claimedByName) ?? "unknown" : "unassigned";
    const claimedAt = task.claimedAt === null || task.claimedAt === undefined ? "null" : framedIsoTime(task.claimedAt) ?? AGENT_ROW_UNPRINTABLE;
    return [
      `${ref ? ref.label : `#${framedInteger(task.taskNumber)}`} [${framedTaskStatus(task.status)}] assignee=${assignee} claimedAt=${claimedAt}${framedTaskMessageRefs(task, channel, v2)}${task.requiresResourceReceipt ? " resource-receipt=pending" : ""}`,
      ...framedRowTexts([...(ref?.texts ?? []), { label: "title", text: String(task.title ?? "") }]),
    ];
  });

  const threadHints = rows.flatMap(({ task, v2, ref }) => {
    // As the text branch: a ref that cannot be typed has no reply line, and neither has a thread of a channel that cannot.
    if (v2) return isTypableRef(ref?.ref) ? [`${ref.ref} → ${formatHint(RAFT_HINTS.taskReply(ref.ref), style)}`] : [];
    const short = framedShortId(task.messageId);
    return short && isTypableRef(channel) ? [`#${framedInteger(task.taskNumber)} → ${formatHint(RAFT_HINTS.messageSend({ target: `${channel}:${short}` }), style)}`] : [];
  });
  const hintHeader = rows.some(({ v2 }) => v2)
    ? `To discuss each task in its own conversation${style === "cli" ? " (the reply body is read from stdin)" : ""}:`
    : "To follow up in each task's thread:";
  const hints = threadHints.length > 0 ? `\n\n${hintHeader}\n${threadHints.join("\n")}` : "";

  // An older Server's assignment message: its text is quoted, whoever worded it.
  const receipt = data.assignmentReceipt
    ? `\n\nAssignment receipt (msg=${framedShortId(data.assignmentReceipt.messageId) ?? AGENT_ROW_UNPRINTABLE}):\n${quoteAgentBodyLines(String(data.assignmentReceipt.content))}`
    : "";

  const sourceTargets = new Map<string, string[]>();
  for (const { task, ref } of rows) {
    if (!isTypableRef(ref?.ref) || !isTypableRef(channel) || !framedShortId(task.sourceMessageId) || !task.claimedById || task.status !== "in_progress") continue;
    const target = agentTaskThreadTarget(channel, task.sourceMessageId!);
    sourceTargets.set(target, [...(sourceTargets.get(target) ?? []), ref.ref]);
  }
  const sourceHints = [...sourceTargets]
    .map(([target, refs]) => `${refs.join(", ")} → ${formatHint(RAFT_HINTS.messageSend({ target }), style)}`)
    .join("\n");
  const sourceHint = sourceHints
    ? `\n\nThe source message's thread now names this task. If you have not confirmed it there yet (what you understood and will do), do it now:\n${sourceHints}`
    : "";

  const rootNotes = new Map<string, string>();
  for (const { task } of rows) {
    const root = framedShortId(task.sourceMessageId);
    const reply = framedShortId(task.sourceThreadReplyId);
    if (!root || !reply) continue;
    rootNotes.set(task.sourceMessageId!, `Source: the thread's root message msg=${root} (you gave a reply in its thread, msg=${reply}).`);
  }
  const rootNote = rootNotes.size > 0 ? `\n${[...rootNotes.values()].join("\n")}` : "";
  // The task's ref in the "can't start" line only from a number that is one.
  const notStarted = formatAgentNotStartedTaskAssigneeLines(
    normalizeAgentNotStartedAgents(data),
    data.tasks.length === 1 && Number.isInteger(data.tasks[0]!.taskNumber) ? formatAgentTaskRef(channel, data.tasks[0]!.taskNumber) : null,
  );
  const notStartedNote = notStarted ? `\n${notStarted}` : "";

  return `Created ${data.tasks.length} task(s) in ${channel}:\n${created.join("\n")}${notStartedNote}${rootNote}${receipt}${hints}${sourceHint}`;
}

/** A claim result as the frames writing reads it: a ref, a number and message ids only when they are what they are named. */
function framedClaimResult(result: AgentClaimResult): AgentClaimResult {
  const { taskRef, taskNumber, messageId, conversationMessageId, ...rest } = result;
  const ref = framedPrintableTaskRef(taskRef);
  return {
    ...rest,
    ...(ref ? { taskRef: ref } : {}),
    ...(typeof taskNumber === "number" && Number.isInteger(taskNumber) ? { taskNumber } : {}),
    ...(typeof messageId === "string" && FRAMED_MESSAGE_ID_RE.test(messageId) ? { messageId } : {}),
    ...(typeof conversationMessageId === "string" && FRAMED_MESSAGE_ID_RE.test(conversationMessageId) ? { conversationMessageId } : {}),
  };
}

/**
 * formatAgentTaskHistory in the frames writing: the title and the
 * description under their label lines, and each event's payload (JSON that
 * holds titles and reasons people wrote) under the event's line.
 */
function framedTaskHistory(data: AgentTaskHistoryData): string {
  const header = [
    `## Task #${framedInteger(data.task.taskNumber)} history — revision ${framedInteger(data.task.revision)}`,
    "",
    ...framedField("Current title", data.task.title, "Current title:"),
    ...(data.task.description === null ? ["Current description: (none set)"] : framedField("Current description", data.task.description, "Current description:")),
  ].join("\n");
  if (data.events.length === 0) return `${header}\n\nNo recorded events.`;
  const events = data.events.map((event) => {
    const former = taskHistoryFormerActor(event);
    const actor = event.actorType === "system" ? "@system" : former ?? agentRowHandle(event.actorName) ?? "unknown";
    const type = typeof event.eventType === "string" && FRAMED_EVENT_TYPE_RE.test(event.eventType) ? event.eventType : AGENT_ROW_UNPRINTABLE;
    return `seq=${framedInteger(event.seq)} time=${framedIsoTime(event.createdAt) ?? AGENT_ROW_UNPRINTABLE} actor=${actor} type=${type}\n${quoteAgentBodyLines(String(JSON.stringify(event.payload)))}`;
  }).join("\n");
  return `${header}\n\n${events}`;
}

/** The source message's preview: its first TASK_VIEW_PREVIEW_CHARS characters, unchanged (line breaks kept); `cut` when there was more. */
function framedSourcePreview(text: string): AgentRowText {
  if (text.length <= TASK_VIEW_PREVIEW_CHARS) return { label: "preview", text };
  const head = text.slice(0, TASK_VIEW_PREVIEW_CHARS);
  // Not half of a character pair.
  const last = head.charCodeAt(head.length - 1);
  return { label: "preview", text: last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head, cut: true };
}

/**
 * formatAgentTaskView in the frames writing:
 *
 *   ## Task #eng:#7 [in_progress]
 *
 *   Current title:
 *     │ Fix the login redirect
 *   Assignee: @alice
 *   Created by: @bob at 2026-11-27 11:39:29Z
 *   Source: msg=ab12cd34 in #eng from @carol
 *     │ Can someone fix the login redirect?
 *     (preview cut)
 *   Following: no — replies do not wake you unless you are @mentioned
 *   Current description:
 *     │ First line
 *     │ second line
 *
 * The discussion rows are messages, each written as a framed row
 * (framedTaskViewMessageLine). A task ref the
 * heading cannot print is `?`, quoted under `  task:`, and the commands built
 * from it are left out.
 */
function framedTaskView(data: AgentTaskViewData, style: RaftHintStyle): string {
  const { task } = data;
  const ref = framedTaskRef(data.taskRef);
  const assignee = task.claimedById || task.claimedByName ? framedAssignee(task) : "unassigned";
  const creator = framedCreator(task);
  const createdAt = framedUtcTime(task.createdAt);
  const reason = typeof data.followReason === "string" && FRAMED_WORD_RE.test(data.followReason) ? ` (${data.followReason})` : "";
  const following = data.following
    ? `yes${reason} — its replies wake you`
    : "no — replies do not wake you unless you are @mentioned";
  const lines = [
    `## Task ${ref.label} [${framedTaskStatus(task.status ?? "unknown")}]`,
    ...formatAgentRowTexts(ref.texts),
    "",
    ...framedField("Current title", task.title, "Current title:"),
    `Assignee: ${assignee}`,
    `Created by: ${creator ? `${creator.name}${framedCreatorDeparted(task) ? " [departed]" : ""}` : "<unknown>"}${createdAt ? ` at ${createdAt}` : ""}`,
    ...(creator ? creator.texts.map((entry) => quoteAgentBodyLines(entry.text)) : []),
  ];
  if (data.sourceMessage) {
    const source = data.sourceMessage;
    const short = framedShortId(source.id) ?? AGENT_ROW_UNPRINTABLE;
    const place = isAgentRowTarget(source.target) ? ` in ${source.target}` : "";
    // A sender the Server marks as not a live account is named like one with no name: nobody.
    const sender = source.senderNoCurrentHandle === true ? null : agentRowHandle(source.senderName);
    if (source.historyLimitMessage) {
      const sentAt = framedUtcTime(source.createdAt);
      // Behind the plan's history window: who sent it and when, and why not what it said.
      lines.push(`Source: msg=${short}${place} — a message${sender ? ` from ${sender}` : ""}${sentAt ? ` at ${sentAt}` : ""}. ${source.historyLimitMessage}`);
    } else {
      lines.push(`Source: msg=${short}${place}${sender ? ` from ${sender}` : ""}`);
      if (hasAgentRowText(source.content)) lines.push(...formatAgentRowTexts([framedSourcePreview(source.content)], "several"));
    }
  } else {
    lines.push("Source: (not recorded)");
  }
  if (data.earlierDiscussion && isAgentRowTarget(data.earlierDiscussion.target) && Number.isInteger(data.earlierDiscussion.replyCount)) {
    lines.push(formatAgentTaskEarlierDiscussion(data.earlierDiscussion, style));
  }
  lines.push(`Following: ${following}`);
  lines.push(...framedField("Current description", task.description, "Current description: (none set)"));
  if (task.isLegacy) lines.push("This task is read-only (legacy).");
  lines.push("");

  const replies = data.conversation.replyCount;
  if (!data.conversation.exists) {
    lines.push("Discussion: none yet — the first reply starts the task's conversation.");
  } else if (data.recentMessages.length === 0) {
    lines.push(data.historyLimited && data.historyLimitMessage
      ? `Discussion: nothing in the history window. ${data.historyLimitMessage}`
      : `Discussion: no messages yet.`);
  } else {
    const shown = data.recentMessages.length;
    lines.push(`Discussion (latest ${shown}${data.hasOlder ? ` of ${Math.max(replies, shown)}` : ""}, oldest first):`);
    if (data.historyLimited && data.historyLimitMessage) lines.push(data.historyLimitMessage);
    for (const message of data.recentMessages) lines.push(framedTaskViewMessageLine(message, style));
  }
  // No ref the commands can be built from: the view ends with the discussion.
  if (!ref.ref) return lines.join("\n");
  lines.push("");

  const oldestSeq = data.recentMessages.find((m) => typeof m.seq === "number")?.seq;
  lines.push("Next:");
  lines.push(`  reply${style === "cli" ? " (body on stdin)" : ""}: ${formatHint(RAFT_HINTS.taskReply(ref.ref), style)}`);
  lines.push(`  read the discussion: ${formatHint(RAFT_HINTS.taskRead(
    data.hasOlder && typeof oldestSeq === "number" && Number.isInteger(oldestSeq) ? { ref: ref.ref, before: oldestSeq } : { ref: ref.ref },
  ), style)}`);
  lines.push(data.following
    ? `  stop following: ${formatHint(RAFT_HINTS.taskUnfollow(ref.ref), style)}`
    : `  follow: ${formatHint(RAFT_HINTS.taskFollow(ref.ref), style)}`);
  return lines.join("\n");
}
