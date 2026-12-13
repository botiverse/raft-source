/**
 * The structure of a task-wording line in a task's conversation ("✏️ Cody
 * renamed #7 to "…"", "✏️ Cody edited the description of #7 "…""), carried
 * as the system message's `actionMetadata`. The English text stays the record
 * (agents, push, search and older clients read it); clients read this to show
 * the line in their own language and to fold a run of renames into one line
 * without parsing the text.
 */

import { readTaskAssignmentNoticeParty, type TaskAssignmentNoticeParty } from "./taskAssignmentNotice";

/** `actionMetadata.kind` of a task-wording line (the stored spelling; never rename it). */
export const TASK_AMEND_NOTICE_KIND = "task-amend";

export interface TaskAmendNoticeMetadata {
  kind: typeof TASK_AMEND_NOTICE_KIND;
  taskNumber: number;
  /** Who edited the task. */
  actor: TaskAssignmentNoticeParty;
  /** What the edit changed. At least one is true. */
  changed: { title: boolean; description: boolean };
  /** The title after the edit, in full (the text shortens it to 80 characters). */
  title: string;
  /**
   * Lines with the same key fold into one when they sit next to each other
   * (the same actor editing the same task): the Server's rule, so clients
   * fold by comparing keys and never by reading the text.
   */
  foldKey: string;
}

/** The fold key of a task-wording line: one actor's edits of one task. */
export function taskAmendFoldKey(taskNumber: number, actor: Pick<TaskAssignmentNoticeParty, "type" | "id">): string {
  return `${TASK_AMEND_NOTICE_KIND}:${taskNumber}:${actor.type}:${actor.id}`;
}

/** The task-wording line's structure from a message's `actionMetadata`; null for anything else. */
export function readTaskAmendNotice(actionMetadata: unknown): TaskAmendNoticeMetadata | null {
  if (!actionMetadata || typeof actionMetadata !== "object") return null;
  const metadata = actionMetadata as Record<string, unknown>;
  if (metadata.kind !== TASK_AMEND_NOTICE_KIND) return null;
  if (typeof metadata.taskNumber !== "number" || typeof metadata.title !== "string") return null;
  const actor = readTaskAssignmentNoticeParty(metadata.actor);
  if (!actor) return null;
  const changed = metadata.changed as Record<string, unknown> | null | undefined;
  if (!changed || typeof changed !== "object") return null;
  const title = changed.title === true;
  const description = changed.description === true;
  if (!title && !description) return null;
  return {
    kind: TASK_AMEND_NOTICE_KIND,
    taskNumber: metadata.taskNumber,
    actor,
    changed: { title, description },
    title: metadata.title,
    foldKey: typeof metadata.foldKey === "string" && metadata.foldKey ? metadata.foldKey : taskAmendFoldKey(metadata.taskNumber, actor),
  };
}
