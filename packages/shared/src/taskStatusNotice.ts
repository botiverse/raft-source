/**
 * The structure of a task status line in a task's conversation ("✅ Cody
 * moved #7 "…" to Done", "Cody moved #7 to Backlog: <reason>"), carried as
 * the system message's `actionMetadata` (docs/contracts/system-notice.md,
 * Typed kinds). Facts only, no copy: a client words the line in its reader's
 * language from its own catalog.
 *
 * The row's `content` stays the record: the one English line
 * formatTaskStatusLine writes (agents, notifications, search, older clients,
 * and the daemon's parseTaskStatusLine read it). taskStatusNoticeEnglish is
 * that line from this structure.
 *
 * A reader shows `content` (readTaskStatusNotice returns null) for another
 * kind, another `version`, a status it does not know, or anything it cannot
 * read. `version` changes only for a change an older reader must not misread;
 * a new optional field does not change it, and unknown keys are ignored.
 */
import type { ActionCardSpecEntityRef } from "./actionCardSpec";
import { formatTaskStatusLine, TASK_STATUS_LINE_EMOJI } from "./agentText/taskStatusLine";
import type { SystemText } from "./systemText";

/** `actionMetadata.kind` of a task status line (the stored spelling; never rename it). */
export const TASK_STATUS_NOTICE_KIND = "task-status";
/** The metadata shape this reader knows. */
export const TASK_STATUS_NOTICE_VERSION = 1;

/** The statuses this version names. Any other status: the client shows `content`. */
export const TASK_STATUS_NOTICE_STATUSES = ["backlog", "todo", "in_progress", "in_review", "done", "closed"] as const;
export type TaskStatusNoticeStatus = (typeof TASK_STATUS_NOTICE_STATUSES)[number];

/** Limits a reader enforces (past them the notice reads as invalid: the client shows `content`). */
export const TASK_STATUS_NOTICE_LIMITS = {
  /** Code points of the title, as the line shows it (the Server writes its one-line summary, at most 80). */
  maxTitleLength: 500,
  /** Code points of the backlog reason (one line; the write refuses more than 500). */
  maxBacklogReasonLength: 500,
  /** Code points of the actor's fallback name. */
  maxFallbackLength: 500,
} as const;

/** Who moved the task: an entity reference, named as the reader knows them now, else by `fallback`. */
export type TaskStatusNoticeActor = Omit<ActionCardSpecEntityRef, "kind"> & { kind: "user" | "agent" };

export interface TaskStatusNoticeMetadata {
  kind: typeof TASK_STATUS_NOTICE_KIND;
  version: typeof TASK_STATUS_NOTICE_VERSION;
  taskNumber: number;
  actor: TaskStatusNoticeActor;
  /** The status the task moved to. */
  status: TaskStatusNoticeStatus;
  /** The title as the line shows it. A Backlog line does not show it; it is here all the same. */
  title: string;
  /** A move to Backlog only: what would bring the task back, one line. */
  backlogReason?: string;
}

const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATUSES: readonly string[] = TASK_STATUS_NOTICE_STATUSES;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const codePoints = (value: string) => Array.from(value).length;
const oneLine = (value: string) => !/[\r\n\u0085\u2028\u2029]/.test(value);
const boundedText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim() !== "" && oneLine(value) && codePoints(value) <= max;

function readActor(value: unknown): TaskStatusNoticeActor | null {
  if (!isRecord(value)) return null;
  const { kind, id, serverId, fallback } = value;
  if (kind !== "user" && kind !== "agent") return null;
  if (typeof id !== "string" || !LOWER_UUID.test(id)) return null;
  if (serverId !== undefined && (typeof serverId !== "string" || !LOWER_UUID.test(serverId))) return null;
  if (!boundedText(fallback, TASK_STATUS_NOTICE_LIMITS.maxFallbackLength)) return null;
  return { kind, id, ...(serverId !== undefined ? { serverId } : {}), fallback };
}

/**
 * The status line's structure from a message's `actionMetadata`; null for
 * anything else, another version, a status this version does not name, or a
 * field it cannot read (a client then shows the row's `content`).
 */
export function readTaskStatusNotice(actionMetadata: unknown): TaskStatusNoticeMetadata | null {
  if (!isRecord(actionMetadata)) return null;
  if (actionMetadata.kind !== TASK_STATUS_NOTICE_KIND || actionMetadata.version !== TASK_STATUS_NOTICE_VERSION) return null;
  const { taskNumber, status, title, backlogReason } = actionMetadata;
  if (typeof taskNumber !== "number" || !Number.isSafeInteger(taskNumber) || taskNumber < 1) return null;
  if (typeof status !== "string" || !STATUSES.includes(status)) return null;
  const actor = readActor(actionMetadata.actor);
  if (!actor) return null;
  if (!boundedText(title, TASK_STATUS_NOTICE_LIMITS.maxTitleLength)) return null;
  if (backlogReason !== undefined) {
    if (status !== "backlog" || !boundedText(backlogReason, TASK_STATUS_NOTICE_LIMITS.maxBacklogReasonLength)) return null;
  }
  return {
    kind: TASK_STATUS_NOTICE_KIND,
    version: TASK_STATUS_NOTICE_VERSION,
    taskNumber,
    actor,
    status: status as TaskStatusNoticeStatus,
    title,
    ...(backlogReason !== undefined ? { backlogReason } : {}),
  };
}

/**
 * The structure the Server stores with a status line, or null where the line
 * gets none (a status this version does not name, an id that is not a
 * lowercase UUID, a field past its bound): the row then has its English
 * `content` only, which every client shows. Never throws.
 */
export function taskStatusNoticeMetadata(input: {
  taskNumber: number;
  actor: { kind: "user" | "agent"; id: string; fallback: string };
  status: string;
  /** As the line shows it (the Server's summary). */
  title: string;
  backlogReason?: string;
}): TaskStatusNoticeMetadata | null {
  return readTaskStatusNotice({
    kind: TASK_STATUS_NOTICE_KIND,
    version: TASK_STATUS_NOTICE_VERSION,
    taskNumber: input.taskNumber,
    actor: { kind: input.actor.kind, id: input.actor.id, fallback: input.actor.fallback },
    status: input.status,
    title: input.title,
    ...(input.status === "backlog" && input.backlogReason ? { backlogReason: input.backlogReason } : {}),
  });
}

/** The row's `content` for this structure: the English line, the actor by fallback. */
export function taskStatusNoticeEnglish(notice: TaskStatusNoticeMetadata): SystemText {
  return formatTaskStatusLine(notice.actor.fallback, notice.taskNumber, notice.title, notice.status, notice.backlogReason);
}

/**
 * The glyph a status line opens with, the same in every language (the
 * record's: "✅" for Done); null for Backlog, whose line has none.
 */
export function taskStatusNoticeGlyph(status: TaskStatusNoticeStatus): string | null {
  return status === "backlog" ? null : TASK_STATUS_LINE_EMOJI[status] ?? null;
}
