import { formatRaftChannelTaskRef, formatRaftDmTaskRef, formatRaftLoungeTaskRef } from "@botiverse/raft-shared";
import type { TaskWaitingOnYou } from "@botiverse/raft-shared";
import { parseTaskWaiting } from "./taskWaiting";

/**
 * Task v2: a task's discussion is its own sub-conversation (`channels.type =
 * 'task'`), not a message's thread. It behaves like a thread (follow, unread,
 * Activity) but has no parent message: its parent is the task.
 *
 * The server surfaces task conversations through the same read models that
 * carry threads (followed threads, the Activity inbox, search, live
 * `message:new` frames). This module is the one place the web client
 * recognizes them and folds them into the thread-shaped client models, so a
 * task conversation row never reaches a code path that needs a parent message
 * (open a thread by parent, jump to a parent in the channel, ...).
 */

/** Which sub-conversation a followed / inbox thread-shaped row stands for. */
export type SubConversationKind = "thread" | "task";

/**
 * `#channel:#7` for a task in a channel, `dm:@peer:#7` for a task in a DM,
 * `lounge:@agent:#7` for a task in an Agent Lounge (`loungeAgentName`: its
 * agent's current name; a Lounge's channel name is a reserved slug, never
 * shown) — the one task address (shared formatter), used for titles in
 * Activity, search and the task dialog. Without a channel name (not loaded
 * yet) the bare `#7`.
 */
export function formatTaskConversationRef(input: {
  taskNumber: number;
  channelName?: string | null;
  channelType?: string | null;
  dmPeerName?: string | null;
  loungeAgentName?: string | null;
}): string {
  if (input.loungeAgentName) return formatRaftLoungeTaskRef(input.loungeAgentName, input.taskNumber);
  if (input.channelType === "dm") {
    if (input.dmPeerName) return formatRaftDmTaskRef(input.dmPeerName, input.taskNumber);
    return `#${input.taskNumber}`;
  }
  const name = input.channelName?.replace(/^#/, "");
  return name ? formatRaftChannelTaskRef(name, input.taskNumber) : `#${input.taskNumber}`;
}

/**
 * Where a task in a DM lives, as a list of tasks across conversations names
 * it: `@Martin` for a task in a DM with Martin (a DM's own name is internal,
 * so an unknown peer names nothing). Null for any other: a channel task's
 * place is named by channelDisplayName (`#design`, a Lounge by its agent).
 */
export function taskConversationLabel(input: { channelType?: string | null }, dmPeerName: string | null): string | null {
  return input.channelType === "dm" && dmPeerName ? dmPeerLabel(dmPeerName) : null;
}

/** A DM's peer as a task list names it: `@martin`. */
export function dmPeerLabel(peerName: string): string {
  return `@${peerName.replace(/^@/, "")}`;
}

/** The label of a task whose conversation is unknown: `#unknown`, or `@unknown` for a DM. */
export function unknownTaskConversationLabel(channelType: string | null | undefined, unknown: string): string {
  return `${channelType === "dm" ? "@" : "#"}${unknown}`;
}

/** `#channel:#7 title` (the task conversation's title in Activity and search). */
export function formatTaskConversationTitle(ref: string, title: string | null | undefined): string {
  const trimmed = title?.trim();
  return trimmed ? `${ref} ${trimmed}` : ref;
}

/** The fields a live message frame carries about its conversation. */
interface ConversationContextLike {
  channelType?: unknown;
  taskId?: unknown;
}

/** A message written in a task conversation (live frames carry its context). */
export function isTaskConversationMessage(message: { conversationContext?: ConversationContextLike | null }): boolean {
  return message.conversationContext?.channelType === "task";
}

/** The task a task-conversation message belongs to, when its frame says so. */
export function taskIdOfConversationMessage(message: { conversationContext?: ConversationContextLike | null }): string | null {
  const taskId = message.conversationContext?.taskId;
  return isTaskConversationMessage(message) && typeof taskId === "string" && taskId.length > 0 ? taskId : null;
}

/**
 * Is this served thread-shaped row (followed threads, Activity) a task
 * conversation? The server marks it `kind: "task"`; a row already folded here
 * carries `conversationKind: "task"`. An ordinary thread whose parent message
 * is a pre-v2 task also names `taskId`, but is `kind: "thread"`.
 */
export function isTaskConversationRow(row: unknown): boolean {
  if (!row || typeof row !== "object") return false;
  const r = row as { kind?: unknown; conversationKind?: unknown };
  return r.kind === "task" || r.conversationKind === "task";
}

/**
 * Task-conversation fields on a thread-shaped client row. `parentMessageId` is
 * empty for a task conversation (it has no parent message): it never matches a
 * real message id, so parent-message lookups miss instead of misfiring, and
 * callers that act on a parent check `conversationKind` first.
 */
export interface TaskConversationRowFields {
  conversationKind?: SubConversationKind;
  /** The task this conversation belongs to (task conversations only). */
  taskId?: string | null;
  /** The task's title (task conversations only). */
  taskTitle?: string | null;
  /**
   * The task waits on the reader (an Activity row of a task conversation,
   * where task_waiting_on_you_v0 is on): who handed it over, when and why
   * (utils/taskWaiting.ts). Absent when it does not wait.
   */
  waiting?: TaskWaitingOnYou;
}

/**
 * Fold a served task-conversation row (`kind: "task"`: `threadChannelId` is the
 * reader's local conversation, `parentChannel*` the task's channel,
 * `parentMessageId` null, plus `taskId` / `taskNumber` / `taskTitle`) into the
 * thread-shaped row the client keeps (followed threads, Activity), so every
 * thread-keyed path (keys, read, Done) applies unchanged.
 */
export function normalizeTaskConversationRow<T>(row: T): T & TaskConversationRowFields {
  if (!isTaskConversationRow(row)) return row as T & TaskConversationRowFields;
  const r = row as unknown as { kind?: unknown; taskId?: unknown; taskTitle?: unknown; taskNumber?: unknown; waiting?: unknown };
  const { waiting: rawWaiting, ...rest } = row as Record<string, unknown>;
  const waiting = parseTaskWaiting(rawWaiting);
  return {
    ...rest,
    kind: r.kind === "task" ? "thread" : r.kind,
    conversationKind: "task",
    parentMessageId: "",
    taskId: typeof r.taskId === "string" ? r.taskId : null,
    taskTitle: typeof r.taskTitle === "string" ? r.taskTitle : null,
    taskNumber: typeof r.taskNumber === "number" ? r.taskNumber : null,
    ...(waiting ? { waiting } : {}),
  } as unknown as T & TaskConversationRowFields;
}

/** A thread-shaped client row that stands for a task conversation. */
export function isTaskConversationItem(row: TaskConversationRowFields | null | undefined): boolean {
  return row?.conversationKind === "task";
}

/**
 * The task conversation id this server can use directly, from a task DTO. The
 * DTO carries the CANONICAL conversation; outside a joint channel that is also
 * the local one. A joint channel's local conversation is resolved by the task
 * dialog (POST /tasks/:id/conversation answers it), so this returns null there.
 */
export function directTaskConversationChannelId(task: {
  conversationChannelId?: string | null;
  channelType?: string | null;
}): string | null {
  if (!task.conversationChannelId) return null;
  return task.channelType === "joint" ? null : task.conversationChannelId;
}

/** `task=<channelId>:task:<taskId>`: the task dialog's deep link (keyed by
 *  the task, not a message), in the main window and in a `_blank` window. */
const TASK_CONVERSATION_PARAM_PREFIX = "task:";

export function formatTaskConversationParam(channelId: string, taskId: string): string {
  return `${channelId}:${TASK_CONVERSATION_PARAM_PREFIX}${taskId}`;
}

/** The task-keyed form of a `task=` value, or null (message-keyed `<ch>:<msg>`, legacy `1`). */
export function parseTaskConversationParam(value: string | null | undefined): { channelId: string; taskId: string } | null {
  if (!value) return null;
  const idx = value.indexOf(":");
  if (idx <= 0) return null;
  const rest = value.slice(idx + 1);
  if (!rest.startsWith(TASK_CONVERSATION_PARAM_PREFIX)) return null;
  const taskId = rest.slice(TASK_CONVERSATION_PARAM_PREFIX.length);
  return taskId ? { channelId: value.slice(0, idx), taskId } : null;
}

/** What a task's Source property shows (#wg-task-v2:#23: a task always has a source). */
export type TaskSourceDisplay = { kind: "message"; id: string } | { kind: "notRecorded" } | null;

/**
 * The message a task was created from, "not recorded" when it has none (a task
 * created before sources were required, or a pre-v2 task whose "source" is the
 * message it was posted as: the server's `sourceRecorded`), or nothing to show
 * (null) for a server that predates `sourceRecorded`, where a pre-v2 task's host
 * stands for its source and the Earlier discussion row already leads there.
 */
export function taskSourceDisplay(task: {
  sourceMessageId?: string | null;
  sourceRecorded?: boolean;
  hostMessageId?: string | null;
  messageId: string;
}): TaskSourceDisplay {
  const sourceId = task.sourceMessageId ?? null;
  if (task.sourceRecorded !== undefined) {
    return task.sourceRecorded && sourceId ? { kind: "message", id: sourceId } : { kind: "notRecorded" };
  }
  // A task v2 task's `messageId` is only its id; its real host is none.
  const hostId = task.hostMessageId !== undefined ? task.hostMessageId : task.messageId;
  if (!sourceId || sourceId === hostId) return null;
  return { kind: "message", id: sourceId };
}
