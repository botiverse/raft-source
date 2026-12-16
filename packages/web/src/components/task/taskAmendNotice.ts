import { readTaskAmendNotice } from "@botiverse/raft-shared";
import type { TaskAmendNoticeMetadata } from "@botiverse/raft-shared";
import type { IntlShape } from "react-intl";

/**
 * A task-wording line ("✏️ Cody renamed #7 to "…"") in the reader's language,
 * from its `actionMetadata` (shared taskAmendNotice.ts); null for any other
 * message, which keeps its English text.
 */
export function taskAmendNoticeLine(actionMetadata: unknown, formatMessage: IntlShape["formatMessage"]): string | null {
  const notice = readTaskAmendNotice(actionMetadata);
  if (!notice) return null;
  const values = { name: actorName(notice, formatMessage), number: String(notice.taskNumber), title: shortTitle(notice.title) };
  if (!notice.changed.title) return formatMessage({ id: "task.amendNotice.description" }, values);
  return formatMessage({ id: notice.changed.description ? "task.amendNotice.renamedAndDescription" : "task.amendNotice.renamed" }, values);
}

/** What a run of task-wording lines folds by: lines with the same `foldKey` are one actor's edits of one task. */
export interface TaskAmendFold {
  foldKey: string;
  /** The actor as the folded line names them. */
  name: string | null;
  taskNumber: number;
  /** The edit changed the title and nothing else. */
  titleOnly: boolean;
  /** The title after the edit. */
  title: string;
}

/** As the stored line shortens it (the Server's summarizeForSystemMessage): one line, at most 80 characters. */
const TITLE_MAX = 80;
export function shortTitle(title: string): string {
  const single = title.replace(/\s+/g, " ").trim();
  return single.length <= TITLE_MAX ? single : `${single.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

/** Lines written before the structure existed: "✏️ Cody changed the title of #7 "…"". */
const LEGACY_AMEND_LINE = /^\S+\s+(.+?) changed (the title and description|the title|the description) of #(\d+) "(.*)"$/u;
/**
 * Lines with today's wording but no structure: a task whose channel is gone
 * writes its line in the host message's thread, without `actionMetadata`.
 */
const RENAME_LINE = /^\S+\s+(.+?) renamed #(\d+) to "(.*)"( and edited its description)?$/u;
const DESCRIPTION_LINE = /^\S+\s+(.+?) edited the description of #(\d+) "(.*)"$/u;

/**
 * The fold of a task-wording line: from its structure (the Server's key), or,
 * for a line without it, from its English text (keyed by the actor's name as
 * the line shows it). Null for anything else.
 */
export function readTaskAmendFold(message: { messageType?: string; content: string; actionMetadata?: unknown }): TaskAmendFold | null {
  if (message.messageType !== "system") return null;
  const notice = readTaskAmendNotice(message.actionMetadata);
  if (notice) {
    return {
      foldKey: notice.foldKey,
      name: notice.actor.displayName ?? notice.actor.name,
      taskNumber: notice.taskNumber,
      titleOnly: notice.changed.title && !notice.changed.description,
      title: notice.title,
    };
  }
  const content = message.content.trim();
  const textFold = (name: string, taskNumber: number, titleOnly: boolean, title: string): TaskAmendFold => (
    { foldKey: `text-task-amend:${taskNumber}:${name}`, name, taskNumber, titleOnly, title }
  );
  const legacy = LEGACY_AMEND_LINE.exec(content);
  if (legacy) return textFold(legacy[1]!, Number(legacy[3]), legacy[2] === "the title", legacy[4]!);
  const rename = RENAME_LINE.exec(content);
  if (rename) return textFold(rename[1]!, Number(rename[2]), !rename[4], rename[3]!);
  const description = DESCRIPTION_LINE.exec(content);
  if (description) return textFold(description[1]!, Number(description[2]), false, description[3]!);
  return null;
}

/** The one line a run of one actor's edits of one task folds into ("✏️ Cody renamed #7 5 times, now "…""): the count and where the title ended up. */
export function taskAmendFoldSummary(folds: readonly TaskAmendFold[], formatMessage: IntlShape["formatMessage"]): string {
  const first = folds[0]!;
  const values = {
    name: first.name ?? formatMessage({ id: "task.amendNotice.someone" }),
    number: String(first.taskNumber),
    count: folds.length,
    title: shortTitle(folds[folds.length - 1]!.title),
  };
  return formatMessage({ id: folds.every((fold) => fold.titleOnly) ? "message.system.summary.taskRenamed" : "message.system.summary.taskEdited" }, values);
}

function actorName(notice: TaskAmendNoticeMetadata, formatMessage: IntlShape["formatMessage"]): string {
  return notice.actor.displayName ?? notice.actor.name ?? formatMessage({ id: "task.amendNotice.someone" });
}
