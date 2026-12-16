import { readTaskAssignmentNotice } from "@botiverse/raft-shared";
import type { TaskAssignmentNoticeParty } from "@botiverse/raft-shared";
import type { IntlShape } from "react-intl";

import { sameParty } from "./taskHandoffNotice";
import { shortTitle } from "./taskAmendNotice";

/** A party as the line names them: display name, else handle; null when the line recorded neither. */
function partyName(party: TaskAssignmentNoticeParty): string | null {
  return party.displayName ?? party.name;
}

/**
 * A claim or unassign line ("📌 Otter took #51 "…"", "🔓 Otter unassigned
 * #51 "…"") in the reader's language, from its `actionMetadata` (shared
 * taskAssignmentNotice.ts). A hand-off to someone else is a card
 * (readTaskHandoffNotice), not this line, and reads null here.
 *
 * The structure has no title: `titleOf` gives the task's title when this
 * client has the task. Null, so the row keeps its English text (which names
 * the title), when the title is not known here, for a line written before
 * `previousAssignee` was recorded (absent, not null: the verb and the "from"
 * depend on it), for any other message, and when a name the line needs was
 * not recorded.
 *
 * A cleared assignee is a release when the actor held the task (the line
 * written by a release or by unassigning yourself reads the same), else an
 * unassign.
 */
export function taskAssignmentNoticeLine(
  actionMetadata: unknown,
  formatMessage: IntlShape["formatMessage"],
  titleOf: (taskNumber: number) => string | null | undefined = () => null,
): string | null {
  const notice = readTaskAssignmentNotice(actionMetadata);
  if (!notice) return null;
  if (notice.assignee && !sameParty(notice.assignee, notice.actor)) return null;
  if (notice.previousAssignee === undefined) return null;
  const name = partyName(notice.actor);
  if (!name) return null;
  const title = titleOf(notice.taskNumber);
  if (!title) return null;
  const values = {
    name,
    number: String(notice.taskNumber),
    hasTitle: "yes",
    title: shortTitle(title),
  };
  if (!notice.assignee) {
    const released = sameParty(notice.previousAssignee, notice.actor);
    return formatMessage({ id: released ? "task.assignmentNotice.released" : "task.assignmentNotice.unassigned" }, values);
  }
  const previous = notice.previousAssignee && !sameParty(notice.previousAssignee, notice.actor) ? notice.previousAssignee : null;
  if (!previous) return formatMessage({ id: "task.assignmentNotice.took" }, values);
  const from = partyName(previous);
  if (!from) return null;
  return formatMessage({ id: "task.assignmentNotice.tookFrom" }, { ...values, from });
}
