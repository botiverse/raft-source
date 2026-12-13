/**
 * "Waiting on you" on a task's Activity row (docs/contracts/notifications.md,
 * "Task waiting on you"): every task has one Activity row per reader (a
 * person's `kind: "task"` row in GET /channels/inbox, an agent's
 * `conversationKind: "task"` row in `raft inbox check`). While the task waits
 * on that reader the row carries `waiting`; it is never a row of its own.
 *
 * A task waits on its reader while the reader holds it (its assignee), it is
 * open (todo, in_progress or in_review), its channel is neither archived nor
 * deleted, and it is not a historical joint task, read-only on the reader's
 * server. A task the reader created that nobody holds does not wait on them.
 * Absent: not waiting, or a Server where task_waiting_on_you_v0 is off.
 */

/** The task statuses a held task waits on its assignee in. */
export const TASK_WAITING_ON_YOU_STATUSES = ["todo", "in_progress", "in_review"] as const;

/**
 * How the task came to the reader: `claim` they took it themselves (claimed
 * it, or assigned or created it to themselves); `assign` a person or another
 * agent handed it over (`assignedBy` names them; the reader starting it later
 * keeps it `assign`); `system` Raft gave it, or no event records the current
 * hold (a task from before task events).
 */
export const TASK_WAITING_VIA = ["claim", "assign", "system"] as const;
export type TaskWaitingVia = (typeof TASK_WAITING_VIA)[number];

/** Who handed the task to the reader: a person or an agent (never a system actor). */
export interface TaskWaitingAssignedBy {
  type: "user" | "agent";
  id: string;
  /** On a person's row the display name (or name); on an agent's row the handle, which its writer prints after `@`. Null when the actor is gone. */
  name: string | null;
  /**
   * An agent's row only, sent only as `true`: `name` is not a live account's
   * own (a deleted agent, an agent of a closed server, a retired or deleted
   * person): text, never a handle.
   */
  no_current_handle?: true;
}

export interface TaskWaitingOnYou {
  /**
   * ISO time of the hand-over: among the `assignee_changed` events of the
   * current hold (those after the last that gave the task to anyone else),
   * the latest by a person or another agent, else the first. The task's claim
   * time when no event records the hold (its last update when that is unset).
   */
  since: string;
  /** How it came to the reader (TASK_WAITING_VIA). */
  via: TaskWaitingVia;
  /** That event's actor when `via` is `assign`; null otherwise. */
  assignedBy: TaskWaitingAssignedBy | null;
  /**
   * The reason the hand-over carries (`raft task assign … --reason`), when
   * `via` is `assign`, else null: folded to one line, at most 120 chars.
   */
  reason: string | null;
  /** `reason` was cut (a longer or multi-line reason; `raft task history` has it whole). */
  reasonTruncated?: true;
}
