import { readTaskStatusNotice, taskStatusNoticeGlyph } from "@botiverse/raft-shared";
import type { TaskStatusNoticeMetadata, TaskStatusNoticeStatus } from "@botiverse/raft-shared";
import type { IntlShape } from "react-intl";
import type { MessageId } from "../../i18n/messages/en";

/** The status as the task panel names it. */
const STATUS_LABEL_ID: Record<TaskStatusNoticeStatus, MessageId> = {
  backlog: "task.status.backlog",
  todo: "task.status.todo",
  in_progress: "task.status.inProgress",
  in_review: "task.status.inReview",
  done: "task.status.done",
  closed: "task.status.closed",
};

/**
 * A task status line ("✅ Cody moved #7 "…" to Done") in the reader's
 * language, from its `actionMetadata` (shared taskStatusNotice.ts); null for
 * any other message, and for a status line whose structure this client cannot
 * read (another version, a status it does not know), which keeps its English
 * text. The actor is named by `nameOf` (default: the name the line was
 * written with); the status glyph is the record's, in every language.
 */
export function taskStatusNoticeLine(
  actionMetadata: unknown,
  formatMessage: IntlShape["formatMessage"],
  nameOf: (actor: TaskStatusNoticeMetadata["actor"]) => string = (actor) => actor.fallback,
): string | null {
  const notice = readTaskStatusNotice(actionMetadata);
  if (!notice) return null;
  const values = {
    name: nameOf(notice.actor),
    number: String(notice.taskNumber),
    title: notice.title,
    status: formatMessage({ id: STATUS_LABEL_ID[notice.status] }),
  };
  if (notice.status === "backlog") {
    // As the record words it: no glyph and no title, and the reason when there is one.
    return notice.backlogReason
      ? formatMessage({ id: "task.statusNotice.backlogReason" }, { ...values, reason: notice.backlogReason })
      : formatMessage({ id: "task.statusNotice.backlog" }, values);
  }
  const line = formatMessage({ id: "task.statusNotice.moved" }, values);
  const glyph = taskStatusNoticeGlyph(notice.status);
  return glyph ? `${glyph} ${line}` : line;
}
