/**
 * The structure of an assignment line in a task's conversation ("📌 Otter
 * assigned #51 "…" to @xxchan: <reason>", "📌 Otter took #51 …", "🔓 Otter
 * unassigned #51 …"), carried as the system message's `actionMetadata`. The
 * text stays the record (agents, notifications and older clients read it);
 * web reads this to draw every hand-off to someone else (with or without a
 * reason) as its actor's message with a card.
 */

/** `actionMetadata.kind` of an assignment line (the stored spelling; never rename it). */
export const TASK_ASSIGNMENT_NOTICE_KIND = "task-assignment";

export interface TaskAssignmentNoticeParty {
  type: "user" | "agent";
  id: string;
  /** Handle (`@name`), when it could be resolved. */
  name: string | null;
  /** The name people read, when it could be resolved. */
  displayName: string | null;
}

export interface TaskAssignmentNoticeMetadata {
  kind: typeof TASK_ASSIGNMENT_NOTICE_KIND;
  taskNumber: number;
  /** Who changed the assignee. */
  actor: TaskAssignmentNoticeParty;
  /** The new assignee; null when the assignee was cleared. */
  assignee: TaskAssignmentNoticeParty | null;
  /**
   * Who held the task before, when someone held it and it changed hands
   * (#wg-task-v2:#29): with the actor and the new assignee, the three people
   * a reassignment involves. Null when nobody held it; absent on lines
   * written before it was recorded.
   */
  previousAssignee?: TaskAssignmentNoticeParty | null;
  /** A hand-off to someone else: what the task waits on them for (`checkTaskAssignReason`). */
  reason?: string;
}

/** A party (`actor`, `assignee`, …) of a task line's structure; null when it is malformed. */
export function readTaskAssignmentNoticeParty(value: unknown): TaskAssignmentNoticeParty | null {
  if (!value || typeof value !== "object") return null;
  const party = value as Record<string, unknown>;
  if ((party.type !== "user" && party.type !== "agent") || typeof party.id !== "string" || !party.id) return null;
  return {
    type: party.type,
    id: party.id,
    name: typeof party.name === "string" && party.name ? party.name : null,
    displayName: typeof party.displayName === "string" && party.displayName ? party.displayName : null,
  };
}

/** The assignment line's structure from a message's `actionMetadata`; null for anything else. */
export function readTaskAssignmentNotice(actionMetadata: unknown): TaskAssignmentNoticeMetadata | null {
  if (!actionMetadata || typeof actionMetadata !== "object") return null;
  const metadata = actionMetadata as Record<string, unknown>;
  if (metadata.kind !== TASK_ASSIGNMENT_NOTICE_KIND) return null;
  if (typeof metadata.taskNumber !== "number") return null;
  const actor = readTaskAssignmentNoticeParty(metadata.actor);
  if (!actor) return null;
  const assignee = metadata.assignee === null ? null : readTaskAssignmentNoticeParty(metadata.assignee);
  if (metadata.assignee !== null && !assignee) return null;
  const reason = typeof metadata.reason === "string" && metadata.reason.trim() ? metadata.reason : undefined;
  // Null (nobody held it) stays apart from absent (an older line).
  const previousAssignee = metadata.previousAssignee === null ? null : readTaskAssignmentNoticeParty(metadata.previousAssignee) ?? undefined;
  return {
    kind: TASK_ASSIGNMENT_NOTICE_KIND,
    taskNumber: metadata.taskNumber,
    actor,
    assignee,
    ...(previousAssignee !== undefined && { previousAssignee }),
    ...(reason !== undefined && { reason }),
  };
}
