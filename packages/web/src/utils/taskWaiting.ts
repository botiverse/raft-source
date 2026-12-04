import { TASK_WAITING_ON_YOU_STATUSES, TASK_WAITING_VIA } from "@botiverse/raft-shared";
import type { TaskWaitingAssignedBy, TaskWaitingOnYou, TaskWaitingVia } from "@botiverse/raft-shared";

/**
 * "Waiting on you" on a task's Activity row (shared taskWaitingOnYou.ts,
 * docs/contracts/notifications.md "Task waiting on you"). The server marks a
 * person's `kind: "task"` row of GET /channels/inbox with `waiting` while the
 * task waits on them (task_waiting_on_you_v0). It is state, not activity
 * (raft-design products/raft-chat "The bell and Activity"): it never moves the
 * row, never changes its time or preview, never counts as unread.
 *
 * The row's `waiting` is the server's, as of the row's last answer; the task
 * itself is live (the task store, from `task:updated`). So the mark shows
 * while the row says it waits and the live task, when the client has it, still
 * waits on the reader: done, closed, moved to backlog or handed to someone else
 * takes it off in place, with no read. A hand-over to the reader is read with
 * the row (store/inboxTaskWaiting.ts): only the server knows who, when and why.
 */

const OPEN_STATUSES: ReadonlySet<string> = new Set(TASK_WAITING_ON_YOU_STATUSES);
const VIAS: ReadonlySet<string> = new Set(TASK_WAITING_VIA);

/** The live task fields the mark follows. */
export interface TaskWaitingLiveTask {
  status: string;
  claimedByType?: "agent" | "user" | null;
  claimedById?: string | null;
}

function parseAssignedBy(raw: unknown): TaskWaitingAssignedBy | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if ((r.type !== "user" && r.type !== "agent") || typeof r.id !== "string" || r.id === "") return null;
  return { type: r.type, id: r.id, name: typeof r.name === "string" && r.name.trim() !== "" ? r.name : null };
}

/**
 * A served row's `waiting`, or null when it has none or one this client can't
 * read (no valid time, an unknown `via`): a row never shows a mark it can't
 * explain.
 */
export function parseTaskWaiting(raw: unknown): TaskWaitingOnYou | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.since !== "string" || Number.isNaN(new Date(r.since).getTime())) return null;
  if (typeof r.via !== "string" || !VIAS.has(r.via)) return null;
  const via = r.via as TaskWaitingVia;
  const assignedBy = via === "assign" ? parseAssignedBy(r.assignedBy) : null;
  const reason = via === "assign" && typeof r.reason === "string" && r.reason.trim() !== "" ? r.reason : null;
  return {
    since: r.since,
    via,
    assignedBy,
    reason,
    ...(reason !== null && r.reasonTruncated === true ? { reasonTruncated: true as const } : {}),
  };
}

export function sameTaskWaiting(a: TaskWaitingOnYou | null | undefined, b: TaskWaitingOnYou | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.since === b.since
    && a.via === b.via
    && (a.assignedBy?.type ?? null) === (b.assignedBy?.type ?? null)
    && (a.assignedBy?.id ?? null) === (b.assignedBy?.id ?? null)
    && (a.assignedBy?.name ?? null) === (b.assignedBy?.name ?? null)
    && (a.reason ?? null) === (b.reason ?? null)
    && (a.reasonTruncated === true) === (b.reasonTruncated === true);
}

type WaitingRow = { conversationKind?: string; waiting?: TaskWaitingOnYou };

/**
 * A row kept over its answer (a newer live reply it shows, a commit-order
 * hold) still takes the answer's `waiting`: it is the task's state, read
 * fresh with every answer, not part of the row's position. Same object when
 * nothing changes.
 */
export function withServedTaskWaiting<T>(kept: T, served: unknown): T {
  const row = kept as T & WaitingRow;
  if (row.conversationKind !== "task") return kept;
  const next = (served as WaitingRow | null | undefined)?.waiting ?? null;
  if (sameTaskWaiting(row.waiting ?? null, next)) return kept;
  if (next) return { ...row, waiting: next };
  const { waiting: _gone, ...rest } = row;
  return rest as T;
}

/** The live task waits on the person: held by them, todo, in progress or in review. */
export function liveTaskWaitsOn(task: TaskWaitingLiveTask, userId: string | null | undefined): boolean {
  return !!userId
    && OPEN_STATUSES.has(task.status)
    && task.claimedByType === "user"
    && task.claimedById === userId;
}

/**
 * The `waiting` a row shows: the served one, unless the live task (when the
 * client holds it) no longer waits on the person.
 */
export function shownTaskWaiting(
  waiting: TaskWaitingOnYou | null | undefined,
  task: TaskWaitingLiveTask | null | undefined,
  userId: string | null | undefined,
): TaskWaitingOnYou | null {
  if (!waiting) return null;
  if (task && !liveTaskWaitsOn(task, userId)) return null;
  return waiting;
}
