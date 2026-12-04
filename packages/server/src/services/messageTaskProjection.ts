import { and, asc, desc, eq, inArray, max, or } from "drizzle-orm";
import { failpoints, type AgentMessage, type AgentMessageSourceTask } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agents, taskEvents, tasks, users } from "../db/schema";
import { UUID_RE } from "../lib/messageId";

export const TASK_CURRENT_PROJECTION_SOURCE = "tasks_current_projection" as const;

/**
 * The mutable task text that currently supersedes an immutable host message.
 *
 * `superseded` keys off an append-only `amended` event, not task revision:
 * claim/status/assignee mutations also increment revision and must not pretend
 * that the host text diverged. The original message content is never replaced.
 */
export interface ProjectedTaskCurrentText {
  title: string;
  description: string | null;
  revision: number;
  superseded: boolean;
  amendedAt: Date | null;
  amendedByType: "user" | "agent" | "system" | null;
  amendedByName: string | null;
  /**
   * `true` when `amendedByName` is not a live account's own name: a deleted
   * agent's (its handle may be another agent's now), a retired person's (a
   * deleted account's tombstone), or the editor has no name at all (no name on
   * the account, or no row). Such a name is text, never a handle. Absent
   * otherwise, and for a system edit.
   */
  amendedByNoCurrentHandle?: true;
  source: typeof TASK_CURRENT_PROJECTION_SOURCE;
}

/**
 * The `messages.task_*` shape, reconstructed for a message whose task fact
 * lives in the canonical `tasks` table.
 *
 * v1.4 moved task storage off the message row, but the message-shaped task
 * fields are a *published interface*: the agent CLI renders
 * `[task #N status=... @assignee]` from them, socket message payloads carry
 * them, and delivery mute-piercing keys on `taskAssigneeType/Id`. Dropping them
 * from the host message would have silently deleted that suffix for every new
 * task. So the columns stop being storage and become a projection — computed
 * from `tasks` on read instead of duplicated on write.
 */
export interface ProjectedMessageTaskFields {
  taskStatus: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "closed";
  taskNumber: number;
  taskAssigneeType: "user" | "agent" | null;
  taskAssigneeId: string | null;
  taskClaimedAt: Date | null;
  taskCompletedAt: Date | null;
  taskCurrentProjection: ProjectedTaskCurrentText;
}

/** Minimal row shape the projection reads and writes. */
export type TaskProjectableRow = {
  id: string;
  taskStatus?: string | null;
  taskNumber?: number | null;
  taskAssigneeType?: "user" | "agent" | null;
  taskAssigneeId?: string | null;
  taskClaimedAt?: Date | null;
  taskCompletedAt?: Date | null;
  taskCurrentProjection?: ProjectedTaskCurrentText;
};

type ProjectedTaskRow<T> = T & { taskCurrentProjection?: ProjectedTaskCurrentText };

type TaskCurrentProjectionRow = {
  id: string;
  title: string;
  description: string | null;
  revision: number;
};

type TaskProjectionLoadOptions = {
  failClosed?: boolean;
};

type SourceTaskLoadOptions = TaskProjectionLoadOptions & {
  /** Add `status_changed_at`: the task's newest created / status_changed / reopened / closed event. */
  includeStatusChangedAt?: boolean;
};

const STATUS_EVENT_TYPES = ["created", "status_changed", "reopened", "closed"] as const;

/**
 * Build the current-text projection for already-authorized canonical task rows.
 *
 * Task-list callers already hold these rows, so this helper deliberately does
 * not re-read `tasks`. Ordinary history callers treat amendment provenance as
 * optional enrichment: failure keeps canonical current text while withholding
 * the unverified superseded marker. Strict drain callers pass `failClosed` so
 * the same failure propagates before response/ack.
 */
export async function loadTaskCurrentProjectionsByTaskId(
  rows: TaskCurrentProjectionRow[],
  executor: DatabaseExecutor = getDb(),
  options: TaskProjectionLoadOptions = {},
): Promise<Map<string, ProjectedTaskCurrentText>> {
  const projections = new Map<string, ProjectedTaskCurrentText>();
  for (const row of rows) {
    projections.set(row.id, {
      title: row.title,
      description: row.description ?? null,
      revision: row.revision,
      superseded: false,
      amendedAt: null,
      amendedByType: null,
      amendedByName: null,
      source: TASK_CURRENT_PROJECTION_SOURCE,
    });
  }
  if (rows.length === 0) return projections;

  const latestAmendmentByTaskId = new Map<string, {
    actorType: "user" | "agent" | "system";
    actorId: string | null;
    createdAt: Date;
  }>();
  try {
    const amendmentRows = await executor
      .select({
        taskId: taskEvents.taskId,
        actorType: taskEvents.actorType,
        actorId: taskEvents.actorId,
        createdAt: taskEvents.createdAt,
      })
      .from(taskEvents)
      .where(and(
        inArray(taskEvents.taskId, rows.map((row) => row.id)),
        eq(taskEvents.eventType, "amended"),
      ))
      .orderBy(desc(taskEvents.seq));
    for (const amendment of amendmentRows) {
      if (!latestAmendmentByTaskId.has(amendment.taskId)) {
        latestAmendmentByTaskId.set(amendment.taskId, amendment);
      }
    }
  } catch (err) {
    if (options.failClosed) throw err;
    console.error("[messageTaskProjection] amendment provenance load failed:", err);
    return projections;
  }

  for (const [taskId, amendment] of latestAmendmentByTaskId) {
    const projection = projections.get(taskId);
    if (!projection) continue;
    projections.set(taskId, {
      ...projection,
      superseded: true,
      amendedAt: amendment.createdAt,
      amendedByType: amendment.actorType,
    });
  }

  const userActorIds = [...new Set([...latestAmendmentByTaskId.values()]
    .filter((event) => event.actorType === "user" && event.actorId)
    .map((event) => event.actorId!))];
  const agentActorIds = [...new Set([...latestAmendmentByTaskId.values()]
    .filter((event) => event.actorType === "agent" && event.actorId)
    .map((event) => event.actorId!))];
  // `live`: the account exists, is not deleted or retired, and has a name. Only then is the name its own handle now.
  const actors = new Map<string, { name: string; live: boolean }>();
  try {
    if (userActorIds.length > 0) {
      const actorRows = await executor
        .select({ id: users.id, name: users.name, retiredAt: users.retiredAt })
        .from(users)
        .where(inArray(users.id, userActorIds));
      for (const actor of actorRows) actors.set(`user:${actor.id}`, { name: actor.name, live: Boolean(actor.name) && !actor.retiredAt });
    }
    if (agentActorIds.length > 0) {
      const actorRows = await executor
        .select({ id: agents.id, name: agents.name, deletedAt: agents.deletedAt })
        .from(agents)
        .where(inArray(agents.id, agentActorIds));
      for (const actor of actorRows) actors.set(`agent:${actor.id}`, { name: actor.name, live: Boolean(actor.name) && !actor.deletedAt });
    }
  } catch (err) {
    if (options.failClosed) throw err;
    console.error("[messageTaskProjection] amendment actor load failed:", err);
    return projections;
  }

  for (const [taskId, amendment] of latestAmendmentByTaskId) {
    // A system edit has no account behind it: it is not marked and reads `editor_kind=system`.
    if (amendment.actorType === "system") continue;
    const projection = projections.get(taskId);
    if (!projection) continue;
    const actor = amendment.actorId ? actors.get(`${amendment.actorType}:${amendment.actorId}`) : undefined;
    projections.set(taskId, {
      ...projection,
      amendedByName: actor?.name ?? null,
      // Marked unless the editor is a live account: no reader may write a deleted agent's name (its handle is free
      // for another agent), a retired person's, or a missing one as a handle.
      ...(!actor?.live && { amendedByNoCurrentHandle: true as const }),
    });
  }
  return projections;
}

/**
 * Load canonical task facts for the given host message ids.
 *
 * One indexed task lookup per batch, followed only for matching tasks by an
 * indexed amendment-history lookup and optional actor-name resolution. Default
 * history reads log and degrade; strict drain reads propagate every query or
 * projection failure and publish no partial Map.
 */
export async function loadCanonicalTaskFactsByMessageId(
  messageIds: string[],
  executor: DatabaseExecutor = getDb(),
  options: TaskProjectionLoadOptions = {},
): Promise<Map<string, ProjectedMessageTaskFields>> {
  if (messageIds.length === 0) return new Map();

  try {
    const loadRows = () => executor
      .select({
        taskId: tasks.id,
        messageId: tasks.messageId,
        status: tasks.status,
        taskNumber: tasks.taskNumber,
        claimedByType: tasks.claimedByType,
        claimedById: tasks.claimedById,
        claimedAt: tasks.claimedAt,
        completedAt: tasks.completedAt,
        title: tasks.title,
        description: tasks.description,
        revision: tasks.revision,
      })
      .from(tasks)
      .where(inArray(tasks.messageId, messageIds));
    const rows = failpoints.enabled
      ? await failpoints.hit<Awaited<ReturnType<typeof loadRows>>>(
        "server.message.taskProjection.canonicalTaskFactsQuery",
        { messageIds },
        loadRows,
      )
      : await loadRows();
    if (!rows) throw new Error("Canonical task fact query completed without rows");

    const currentProjections = await loadTaskCurrentProjectionsByTaskId(
      rows.map((row) => ({
        id: row.taskId,
        title: row.title,
        description: row.description,
        revision: row.revision,
      })),
      executor,
      options,
    );

    // Build privately and publish only after every matching row has a complete
    // projection. This prevents a mid-loop failure from masquerading as a
    // successful partial lookup at strict drain boundaries.
    const facts = new Map<string, ProjectedMessageTaskFields>();
    for (const row of rows) {
      if (!row.messageId) continue;
      const taskCurrentProjection = currentProjections.get(row.taskId);
      if (!taskCurrentProjection) {
        throw new Error(`Missing current projection for canonical task ${row.taskId}`);
      }
      facts.set(row.messageId, {
        taskStatus: row.status,
        taskNumber: row.taskNumber,
        taskAssigneeType: row.claimedByType ?? null,
        taskAssigneeId: row.claimedById ?? null,
        taskClaimedAt: row.claimedAt ?? null,
        taskCompletedAt: row.completedAt ?? null,
        taskCurrentProjection,
      });
    }
    return facts;
  } catch (err) {
    if (options.failClosed) throw err;
    console.error("[messageTaskProjection] canonical task fact load failed:", err);
    return new Map();
  }
}

export function toAgentTaskCurrentProjection(
  projection: ProjectedTaskCurrentText,
): AgentMessage["task_current_projection"] {
  return {
    title: projection.title,
    description: projection.description,
    revision: projection.revision,
    superseded: projection.superseded,
    amended_at: projection.amendedAt?.toISOString() ?? null,
    amended_by_type: projection.amendedByType,
    amended_by_name: projection.amendedByName,
    ...(projection.amendedByNoCurrentHandle && { amended_by_no_current_handle: true }),
    source: projection.source,
  };
}

/**
 * Task v2: every task hanging under each given chat message, ascending by
 * number, as the agent-facing `source_tasks` list: the tasks created from it
 * (`tasks.source_message_id`) and a task created before task v2 that was
 * posted as (or converted from) it (`tasks.message_id`), so every task
 * bracket names tasks by ref (`[tasks #proj:#7 …]`). Anchors are never source
 * messages, so they never get an entry.
 */
export async function loadAgentSourceTasksByMessageId(
  messageIds: readonly string[],
  executor: DatabaseExecutor = getDb(),
  options: SourceTaskLoadOptions = {},
): Promise<Map<string, AgentMessageSourceTask[]>> {
  const ids = [...new Set(messageIds.filter((id) => UUID_RE.test(id)))];
  const bySource = new Map<string, AgentMessageSourceTask[]>();
  if (ids.length === 0) return bySource;
  try {
    const loadRows = () => executor
      .select({
        id: tasks.id,
        sourceMessageId: tasks.sourceMessageId,
        hostMessageId: tasks.messageId,
        taskNumber: tasks.taskNumber,
        status: tasks.status,
        claimedByType: tasks.claimedByType,
        claimedById: tasks.claimedById,
      })
      .from(tasks)
      .where(or(inArray(tasks.sourceMessageId, ids), inArray(tasks.messageId, ids)))
      .orderBy(asc(tasks.taskNumber));
    const rows = failpoints.enabled
      ? await failpoints.hit<Awaited<ReturnType<typeof loadRows>>>("server.message.taskProjection.sourceTasksQuery", { messageIds: ids }, loadRows)
      : await loadRows();
    if (!rows) throw new Error("Source task query completed without rows");
    if (rows.length === 0) return bySource;
    const idSet = new Set(ids);
    // A task hangs under its source message, or (pre-v2) its host message.
    const anchorOf = (row: { sourceMessageId: string | null; hostMessageId: string | null }) => (
      row.sourceMessageId && idSet.has(row.sourceMessageId)
        ? row.sourceMessageId
        : row.hostMessageId && idSet.has(row.hostMessageId) ? row.hostMessageId : null
    );

    const visible = rows.filter((row) => anchorOf(row) !== null);
    if (visible.length === 0) return bySource;

    // `live`: the account is not deleted or retired and has a name. Only then is the name its own handle now.
    const names = new Map<string, { name: string; live: boolean }>();
    const userIds = [...new Set(visible.filter((row) => row.claimedByType === "user" && row.claimedById).map((row) => row.claimedById!))];
    const agentIds = [...new Set(visible.filter((row) => row.claimedByType === "agent" && row.claimedById).map((row) => row.claimedById!))];
    if (userIds.length > 0) {
      for (const row of await executor.select({ id: users.id, name: users.name, retiredAt: users.retiredAt }).from(users).where(inArray(users.id, userIds))) {
        names.set(`user:${row.id}`, { name: row.name, live: Boolean(row.name) && !row.retiredAt });
      }
    }
    if (agentIds.length > 0) {
      for (const row of await executor.select({ id: agents.id, name: agents.name, deletedAt: agents.deletedAt }).from(agents).where(inArray(agents.id, agentIds))) {
        names.set(`agent:${row.id}`, { name: row.name, live: Boolean(row.name) && !row.deletedAt });
      }
    }

    const statusChangedAt = new Map<string, string>();
    if (options.includeStatusChangedAt) {
      const changed = await executor
        .select({ taskId: taskEvents.taskId, at: max(taskEvents.createdAt) })
        .from(taskEvents)
        .where(and(inArray(taskEvents.taskId, visible.map((row) => row.id)), inArray(taskEvents.eventType, [...STATUS_EVENT_TYPES])))
        .groupBy(taskEvents.taskId);
      for (const row of changed) {
        if (row.at) statusChangedAt.set(row.taskId, new Date(row.at).toISOString());
      }
    }

    for (const row of visible) {
      const anchor = anchorOf(row)!;
      const list = bySource.get(anchor) ?? [];
      list.push({
        number: row.taskNumber,
        status: row.status,
        assignee_type: row.claimedByType === "user" ? "human" : row.claimedByType ?? null,
        assignee_id: row.claimedById ?? null,
        assignee_name: row.claimedById ? names.get(`${row.claimedByType}:${row.claimedById}`)?.name ?? null : null,
        // An assignee who is not a live account (a deleted or retired person, one with no name, a deleted agent whose
        // claim was not released, or no row): the name is never a handle to write.
        ...(row.claimedById != null && !names.get(`${row.claimedByType}:${row.claimedById}`)?.live && { assignee_no_current_handle: true as const }),
        ...(options.includeStatusChangedAt ? { status_changed_at: statusChangedAt.get(row.id) ?? null } : {}),
      });
      bySource.set(anchor, list);
    }
    return bySource;
  } catch (err) {
    if (options.failClosed) throw err;
    console.error("[messageTaskProjection] source task load failed:", err);
    return new Map();
  }
}

/**
 * Attach `source_tasks` (task v2, see loadAgentSourceTasksByMessageId) to
 * agent-facing message rows keyed by `id`. Rows without tasks come back
 * unchanged.
 */
export async function withAgentSourceTasks<T extends { id?: unknown; senderType?: unknown }>(
  rows: T[],
  executor?: DatabaseExecutor,
): Promise<Array<T & { source_tasks?: AgentMessageSourceTask[] }>> {
  const ids = rows
    .filter((row) => row.senderType !== "external_projection")
    .map((row) => row.id)
    .filter((id): id is string => typeof id === "string");
  if (ids.length === 0) return rows;
  const sourceTasks = await loadAgentSourceTasksByMessageId(ids, executor);
  if (sourceTasks.size === 0) return rows;
  return rows.map((row) => {
    const list = typeof row.id === "string" && row.senderType !== "external_projection" ? sourceTasks.get(row.id) : undefined;
    return list ? { ...row, source_tasks: list } : row;
  });
}

/**
 * These message rows, for an agent: one whose own task assignee
 * (`taskAssigneeId`, a task from before task v2) is not a live account is
 * marked `taskAssigneeNoCurrentHandle: true`, so its `taskAssigneeName` is
 * never written as a handle. Not live: a retired (or deleted) person, a
 * person with no name (the row names them `User`), a deleted agent whose
 * claim was not released. Agents only: the rows people's clients are served
 * from do not carry the key. Two queries for the page, none when no row has
 * an assignee. If the lookup fails, every assignee on the page is marked: a
 * name that could not be checked is not written as a handle.
 */
export async function withAgentTaskAssigneeMarks<T extends { taskAssigneeType?: unknown; taskAssigneeId?: unknown }>(
  rows: readonly T[],
  executor: DatabaseExecutor = getDb(),
): Promise<Array<T & { taskAssigneeNoCurrentHandle?: true }>> {
  const idsOf = (type: "user" | "agent") => [...new Set(rows
    .filter((row) => (type === "user" ? row.taskAssigneeType === "user" || row.taskAssigneeType === "human" : row.taskAssigneeType === "agent"))
    .map((row) => row.taskAssigneeId)
    .filter((id): id is string => typeof id === "string" && UUID_RE.test(id)))];
  const userIds = idsOf("user");
  const agentIds = idsOf("agent");
  if (userIds.length === 0 && agentIds.length === 0) return [...rows];
  let notLive: Set<string> | null = new Set();
  try {
    const [userRows, agentRows] = await Promise.all([
      userIds.length === 0 ? [] : executor.select({ id: users.id, name: users.name, retiredAt: users.retiredAt }).from(users).where(inArray(users.id, userIds)),
      agentIds.length === 0 ? [] : executor.select({ id: agents.id, name: agents.name, deletedAt: agents.deletedAt }).from(agents).where(inArray(agents.id, agentIds)),
    ]);
    for (const row of userRows) if (!row.name || row.retiredAt) notLive.add(row.id);
    for (const row of agentRows) if (!row.name || row.deletedAt) notLive.add(row.id);
  } catch (err) {
    console.error("[messageTaskProjection] task assignee account load failed:", err);
    notLive = null;
  }
  return rows.map((row) => (typeof row.taskAssigneeId === "string" && (notLive === null || notLive.has(row.taskAssigneeId))
    ? { ...row, taskAssigneeNoCurrentHandle: true as const }
    : row));
}

function withoutQueuedTaskFields(message: AgentMessage): AgentMessage {
  const {
    source_tasks: _sourceTasks,
    task_status: _taskStatus,
    task_number: _taskNumber,
    task_assignee_type: _taskAssigneeType,
    task_assignee_id: _taskAssigneeId,
    task_assignee_name: _taskAssigneeName,
    task_assignee_no_current_handle: _taskAssigneeNoCurrentHandle,
    task_current_projection: _taskCurrentProjection,
    ...plainMessage
  } = message;
  return plainMessage;
}

/**
 * Refresh task facts at the queue drain boundary.
 *
 * A message can be delivered before its task is amended (or even converted
 * into a task) and drained afterwards. Enqueue-time task fields are therefore
 * only a snapshot. Every persisted message id in the returned batch is
 * checked against the canonical task tables immediately before response/ack.
 *
 * This path is intentionally fail-closed: unlike history reads, a drain cannot
 * degrade to queued task fields because the caller would then acknowledge a
 * stale snapshot as current. Any canonical/provenance failure rejects the
 * whole drain so the orchestrator keeps the batch for a later retry.
 */
export async function refreshQueuedAgentTaskProjections(
  queuedMessages: readonly AgentMessage[],
  executor: DatabaseExecutor = getDb(),
): Promise<AgentMessage[]> {
  const persistedMessageIds = [...new Set(queuedMessages
    .map((message) => message.message_id)
    .filter((messageId): messageId is string => typeof messageId === "string" && UUID_RE.test(messageId)))];
  if (persistedMessageIds.length === 0) return [...queuedMessages];

  const facts = await loadCanonicalTaskFactsByMessageId(
    persistedMessageIds,
    executor,
    { failClosed: true },
  );
  // Task v2: the tasks hanging under each message.
  const sourceTasks = await loadAgentSourceTasksByMessageId(
    persistedMessageIds,
    executor,
    { failClosed: true },
  );

  return queuedMessages.map((queuedMessage) => {
    const stripped = withoutQueuedTaskFields(queuedMessage);
    const sourceTaskList = queuedMessage.message_id && queuedMessage.sender_type !== "third_party_app"
      ? sourceTasks.get(queuedMessage.message_id)
      : undefined;
    const message: AgentMessage = sourceTaskList ? { ...stripped, source_tasks: sourceTaskList } : stripped;
    const fact = queuedMessage.message_id ? facts.get(queuedMessage.message_id) : undefined;
    if (!fact) return message;

    const projectedAssigneeType = fact.taskAssigneeType === "user"
      ? "human"
      : fact.taskAssigneeType;
    const sameAssignee = queuedMessage.task_assignee_type === projectedAssigneeType
      && queuedMessage.task_assignee_id === fact.taskAssigneeId;
    return {
      ...message,
      task_status: fact.taskStatus,
      task_number: fact.taskNumber,
      task_assignee_type: projectedAssigneeType,
      task_assignee_id: fact.taskAssigneeId,
      task_assignee_name: sameAssignee ? queuedMessage.task_assignee_name ?? null : null,
      // The queued name's mark goes with the name.
      ...(sameAssignee && queuedMessage.task_assignee_no_current_handle === true && { task_assignee_no_current_handle: true }),
      task_current_projection: toAgentTaskCurrentProjection(fact.taskCurrentProjection),
    };
  });
}

/**
 * Overlay canonical task facts onto message rows.
 *
 * The canonical row wins whenever it exists. That is the same tie-break the
 * read/mutation paths use (`resolveTaskById`, `listTasks`' anti-join): once a
 * task exists in `tasks`, any surviving `messages.task_*` columns for the same
 * message are a stale shadow from before the backfill, never a second truth.
 *
 * Returns new objects; callers may hold the inputs elsewhere.
 */
export function projectTaskFactsOntoRows<T extends TaskProjectableRow>(
  rows: T[],
  facts: Map<string, ProjectedMessageTaskFields>,
): Array<ProjectedTaskRow<T>> {
  if (facts.size === 0) return rows as Array<ProjectedTaskRow<T>>;
  return rows.map((row) => {
    const fact = facts.get(row.id);
    return (fact ? { ...row, ...fact } : row) as ProjectedTaskRow<T>;
  });
}

/** Load + overlay in one step, for read paths that just want projected rows. */
export async function withProjectedTaskFacts<T extends TaskProjectableRow>(
  rows: T[],
  executor?: DatabaseExecutor,
): Promise<Array<ProjectedTaskRow<T>>> {
  if (rows.length === 0) return rows as Array<ProjectedTaskRow<T>>;
  const facts = await loadCanonicalTaskFactsByMessageId(rows.map((row) => row.id), executor);
  return projectTaskFactsOntoRows(rows, facts);
}
