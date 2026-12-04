import { createContext } from "react";
import type { IntlShape } from "react-intl";
import type { TaskWaitingOnYou } from "@botiverse/raft-shared";
import { formatShortRelativeTime } from "../../utils/relativeTime";

/**
 * The tooltip of a task's status chip while the task waits on the reader: the
 * status name first (the chip says "Waiting on you" instead), then who handed
 * the task over and when ("Bugen assigned it to you · 2h ago", "You took it ·
 * 2h ago", "Assigned to you · 2h ago"), and the hand-over's reason when it
 * carries one: the server's, folded to one line of at most 120 characters,
 * ending in "…" when it was cut (`raft task history` has it whole).
 */
export function taskWaitingDetail(
  formatMessage: IntlShape["formatMessage"],
  locale: string,
  waiting: TaskWaitingOnYou,
  status: string,
): string {
  const time = formatShortRelativeTime(waiting.since, locale) ?? "";
  const name = waiting.via === "assign" ? waiting.assignedBy?.name ?? null : null;
  const who = name
    ? formatMessage({ id: "activity.list.waiting.assignedBy" }, { name, time })
    : waiting.via === "claim"
      ? formatMessage({ id: "activity.list.waiting.claimed" }, { time })
      : formatMessage({ id: "activity.list.waiting.assigned" }, { time });
  // A cut reason ends in the ellipsis, the same mark in every language.
  const reason = waiting.via === "assign" && waiting.reason
    ? waiting.reasonTruncated ? `${waiting.reason}…` : waiting.reason
    : null;
  return reason
    ? formatMessage({ id: "activity.list.waiting.detail" }, { status, who, reason })
    : formatMessage({ id: "activity.list.waiting.detailNoReason" }, { status, who });
}

/** True: the status chips below open their tooltip at first (a visual case of the hover card, which has no pointer). */
export const TaskWaitingStatusOpenContext = createContext(false);
