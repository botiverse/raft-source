import { readTaskAssignmentNotice } from "@botiverse/raft-shared";
import type { TaskAssignmentNoticeMetadata, TaskAssignmentNoticeParty } from "@botiverse/raft-shared";

import type { Message } from "../../store/messageStore";

type NoticeSlice = Pick<Message, "id" | "messageType"> & Partial<Pick<Message, "actionMetadata">>;

/**
 * A hand-off, read from an assignment line's `actionMetadata`: the task went
 * to someone other than whoever moved it, with or without a reason. Null for
 * any other message, a claim ("took") and an unassign included: those stay
 * one-line events.
 */
export type TaskHandoffNotice = TaskAssignmentNoticeMetadata & { assignee: TaskAssignmentNoticeParty };

function isTaskHandoff(notice: TaskAssignmentNoticeMetadata | null): notice is TaskHandoffNotice {
  return Boolean(notice?.assignee && !sameParty(notice.assignee, notice.actor));
}

export function readTaskHandoffNotice(message: Pick<Message, "messageType"> & Partial<Pick<Message, "actionMetadata">>): TaskHandoffNotice | null {
  if (message.messageType !== "system") return null;
  const notice = readTaskAssignmentNotice(message.actionMetadata);
  return isTaskHandoff(notice) ? notice : null;
}

/** A hand-off's place in its conversation's timeline. */
export interface TaskHandoffTimeline {
  /**
   * Who held the task before the hand-off: its line's `previousAssignee`
   * (null: nobody), or for a line written before that was recorded, the
   * assignee of the latest earlier assignment or release line here (null
   * when there is none).
   */
  previous: TaskAssignmentNoticeParty | null;
  /**
   * The task goes back to whoever handed it to the actor: the latest earlier
   * line here that gave the task to the actor was made by the new assignee.
   */
  back: boolean;
}

export function sameParty(a: TaskAssignmentNoticeParty | null, b: TaskAssignmentNoticeParty | null): boolean {
  return a !== null && b !== null && a.type === b.type && a.id === b.id;
}

/**
 * For each hand-off in a task's conversation, who held the task before it and
 * whether it hands the task back. Messages are in timeline order.
 */
export function taskHandoffTimeline(messages: readonly NoticeSlice[]): ReadonlyMap<string, TaskHandoffTimeline> {
  const timeline = new Map<string, TaskHandoffTimeline>();
  let holder: TaskAssignmentNoticeParty | null = null;
  // Who gave the task to whom, latest last.
  const given: { to: TaskAssignmentNoticeParty; by: TaskAssignmentNoticeParty }[] = [];
  for (const message of messages) {
    if (message.messageType !== "system") continue;
    const notice = readTaskAssignmentNotice(message.actionMetadata);
    if (!notice) continue;
    if (isTaskHandoff(notice)) {
      timeline.set(message.id, {
        previous: notice.previousAssignee !== undefined ? notice.previousAssignee : holder,
        back: sameParty(lastGivenBy(given, notice.actor), notice.assignee),
      });
    }
    if (notice.assignee) given.push({ to: notice.assignee, by: notice.actor });
    holder = notice.assignee;
  }
  return timeline;
}

/** Who made the latest line here that gave the task to `party`; null when none did. */
function lastGivenBy(
  given: readonly { to: TaskAssignmentNoticeParty; by: TaskAssignmentNoticeParty }[],
  party: TaskAssignmentNoticeParty,
): TaskAssignmentNoticeParty | null {
  for (let i = given.length - 1; i >= 0; i -= 1) {
    if (sameParty(given[i]!.to, party)) return given[i]!.by;
  }
  return null;
}
