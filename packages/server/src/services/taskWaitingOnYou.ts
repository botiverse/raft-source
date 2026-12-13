// "Waiting on you" on a task's Activity row (shared taskWaitingOnYou.ts,
// docs/contracts/notifications.md "Task waiting on you"). One rule for both
// surfaces: a person's `kind: "task"` rows of GET /channels/inbox
// (channelService.getInboxItems) and an agent's task rows of `raft inbox
// check` (channelService.listAgentInboxWithShownTargets).
//
// A task waits on reader R when R holds it (tasks.claimed_by_*), it is todo,
// in_progress or in_review, neither its channel (tasks.channel_id, the storage
// channel) nor the reader's local parent channel of the row is archived or
// deleted, and it is not a historical joint task, read-only on R's server
// (taskChannelSurface getTaskReadOnlyReason, the rule every task write uses).
// A task R created that nobody holds never waits on R.
//
// Cost, only where task_waiting_on_you_v0 is on for the reader's server and
// the page has task rows: one statement for the candidate tasks (unnest of the
// page's task ids and local parent ids, tasks and both channels by primary
// key), the batched task surface resolver for the survivors' local parents,
// one read of their assignee_changed events (idx_task_events_task), and one
// name lookup (users UNION ALL agents with each agent's server, by primary
// key; it reads whether each is a live account too). Never N+1.
//
// It only annotates rows, so it never fails its caller: a failed read leaves
// every row without `waiting` and is a trace event (TASK_WAITING_ON_YOU_EVENT).
import {
  agentInboxPreview,
  TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY,
  TASK_WAITING_ON_YOU_STATUSES,
  type TaskWaitingAssignedBy,
  type TaskWaitingOnYou,
  type TaskWaitingVia,
} from "@botiverse/raft-shared";
import { sql } from "drizzle-orm";

import type { DatabaseExecutor } from "../db/index";
import { agentNamedActorMarkField, isLiveAgentRow, isLiveUserRow } from "./agentAccountMarks";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { recordTraceEvent } from "../tracing/semanticTrace";
import { cachedServerFlagAnswers } from "./featureFlagReadCache";
import { evaluateFeatureFlag } from "./featureFlagService";
import { getTaskReadOnlyReason, resolveTaskChannelSurfaces } from "./taskChannelSurface";

export const TASK_WAITING_ON_YOU_EVENT = "server.task_waiting_on_you.read";

/** The reader of the Activity rows: a person or an agent. */
export type TaskWaitingReader = { type: "user" | "agent"; id: string };

/** One task row of the page: the task and the reader's LOCAL parent channel of the row. */
export type TaskWaitingRowRef = { taskId: string; localParentChannelId: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Outside any transaction (the flag read uses its own connection when the cache misses). */
async function taskWaitingOnYouEnabled(serverId: string): Promise<boolean> {
  try {
    const [enabled] = await cachedServerFlagAnswers([serverId], TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY, async () => [
      (await evaluateFeatureFlag({ key: TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY, serverId })).enabled === true,
    ]);
    return enabled === true;
  } catch (err) {
    console.error("[TaskWaitingOnYou] flag evaluation failed; reading it as off", serializeErrorForLog(err));
    return false;
  }
}

/** A timestamptz column as the driver hands it back (pg: Date; pglite raw rows may be text). */
type DbTimestamp = Date | string;

function toIso(value: DbTimestamp): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

/**
 * The tasks of `rows` that wait on `reader`, by task id. Empty when the flag
 * is off for `serverId` (nothing is read), when no row is a task's, or when a
 * read fails. `serverId` is the reader's server: where the read-only joint
 * rule is judged.
 */
export async function taskWaitingForReader(
  executor: DatabaseExecutor,
  input: { serverId: string; reader: TaskWaitingReader; rows: readonly TaskWaitingRowRef[] },
): Promise<Map<string, TaskWaitingOnYou>> {
  const out = new Map<string, TaskWaitingOnYou>();
  const refs = [...new Map(input.rows
    .filter((row) => UUID_RE.test(row.taskId) && UUID_RE.test(row.localParentChannelId))
    .map((row) => [row.taskId, row])).values()];
  if (refs.length === 0 || !UUID_RE.test(input.reader.id)) return out;
  if (!await taskWaitingOnYouEnabled(input.serverId)) return out;
  const startedAt = performance.now();
  try {
    await readTaskWaiting(executor, input.serverId, input.reader, refs, out);
    recordTraceEvent(TASK_WAITING_ON_YOU_EVENT, {
      reader_type: input.reader.type,
      task_rows: refs.length,
      rows_marked: out.size,
      duration_ms: Math.round(performance.now() - startedAt),
      failed: false,
    });
  } catch (error) {
    out.clear();
    recordTraceEvent(TASK_WAITING_ON_YOU_EVENT, {
      reader_type: input.reader.type,
      task_rows: refs.length,
      duration_ms: Math.round(performance.now() - startedAt),
      failed: true,
      error: error instanceof Error ? `${error.name}: ${error.message.slice(0, 200)}` : String(error).slice(0, 200),
    });
  }
  return out;
}

async function readTaskWaiting(
  executor: DatabaseExecutor,
  serverId: string,
  reader: TaskWaitingReader,
  refs: readonly TaskWaitingRowRef[],
  out: Map<string, TaskWaitingOnYou>,
): Promise<void> {
  // 1. The tasks R holds, open, with both channels live.
  const held = (await executor.execute(sql`
    SELECT t.id AS task_id, input.local_channel_id, t.created_at, t.claimed_at, t.updated_at
    FROM unnest(
      ${sql.param(refs.map((row) => row.taskId))}::uuid[],
      ${sql.param(refs.map((row) => row.localParentChannelId))}::uuid[]
    ) AS input(task_id, local_channel_id)
    JOIN tasks AS t ON t.id = input.task_id
    JOIN channels AS storage ON storage.id = t.channel_id
    JOIN channels AS local ON local.id = input.local_channel_id
    WHERE t.claimed_by_type = ${reader.type}
      AND t.claimed_by_id = ${reader.id}
      AND t.status IN (${sql.join(TASK_WAITING_ON_YOU_STATUSES.map((status) => sql`${status}`), sql`, `)})
      AND storage.deleted_at IS NULL AND storage.archived_at IS NULL
      AND local.deleted_at IS NULL AND local.archived_at IS NULL
  `)).rows as Array<{ task_id: string; local_channel_id: string; created_at: DbTimestamp; claimed_at: DbTimestamp | null; updated_at: DbTimestamp }>;
  if (held.length === 0) return;

  // 2. Not a historical joint task, read-only on R's server. A parent that
  // resolves to no task surface here (gone, or not R's server's) is no wait.
  const surfaces = await resolveTaskChannelSurfaces(serverId, [...new Set(held.map((row) => String(row.local_channel_id)))]);
  const waiting = held.filter((row) => {
    const surface = surfaces.get(String(row.local_channel_id));
    if (!surface) return false;
    return getTaskReadOnlyReason(surface.localChannel, row.created_at) === null;
  });
  if (waiting.length === 0) return;

  // 3. The events of the current hold: the trailing run of assignee_changed
  // events that give the task to R, after the last one that gave it to anyone
  // else. An older assignment to R (assigned, moved on, taken back) is not
  // this hold's. A hold no event records (a task from before task events)
  // has no run.
  const runs = (await executor.execute(sql`
    WITH e AS (
      SELECT e.task_id, e.seq, e.actor_type, e.actor_id, e.created_at,
        CASE WHEN jsonb_typeof(e.payload -> 'reason') = 'string' THEN e.payload ->> 'reason' END AS reason,
        (e.payload ->> 'assigneeType' IS NOT DISTINCT FROM ${reader.type}
          AND e.payload ->> 'assigneeId' IS NOT DISTINCT FROM ${reader.id}) AS to_reader
      FROM task_events AS e
      WHERE e.task_id = ANY(${sql.param(waiting.map((row) => String(row.task_id)))}::uuid[])
        AND e.event_type = 'assignee_changed'
    ), cut AS (
      SELECT task_id, max(seq) FILTER (WHERE NOT to_reader) AS seq FROM e GROUP BY task_id
    )
    SELECT e.task_id, e.seq, e.actor_type, e.actor_id, e.created_at, e.reason
    FROM e JOIN cut ON cut.task_id = e.task_id
    WHERE e.to_reader AND (cut.seq IS NULL OR e.seq > cut.seq)
    ORDER BY e.task_id, e.seq
  `)).rows as HoldEvent[];
  const runByTask = new Map<string, HoldEvent[]>();
  for (const event of runs) {
    const taskId = String(event.task_id);
    runByTask.set(taskId, [...(runByTask.get(taskId) ?? []), event]);
  }
  const isReader = (event: HoldEvent) => event.actor_type === reader.type && event.actor_id === reader.id;
  const personOf = (event: HoldEvent): Omit<TaskWaitingAssignedBy, "name"> | null => {
    if (!event.actor_id || !UUID_RE.test(event.actor_id) || isReader(event)) return null;
    return event.actor_type === "user" || event.actor_type === "agent" ? { type: event.actor_type, id: event.actor_id } : null;
  };
  // The hand-over of each hold: its latest assignment by a person or another
  // agent (R starting a task assigned to it writes a claim event after it,
  // which does not take the credit); else its first event (R's own claim, or
  // Raft's).
  const handOver = new Map<string, HoldEvent>();
  for (const [taskId, run] of runByTask) {
    handOver.set(taskId, [...run].reverse().find((event) => personOf(event) !== null) ?? run[0]!);
  }

  // 4. The names of who handed them over.
  const actors = [...handOver.values()].map(personOf).filter((actor): actor is Omit<TaskWaitingAssignedBy, "name"> => actor !== null);
  const userIds = [...new Set(actors.filter((actor) => actor.type === "user").map((actor) => actor.id))];
  const agentIds = [...new Set(actors.filter((actor) => actor.type === "agent").map((actor) => actor.id))];
  const names = new Map<string, string>();
  // The live accounts among them (platform/actors.ts isLiveUserRow, isLiveAgentRow), from the same rows.
  const live = new Set<string>();
  if (userIds.length > 0 || agentIds.length > 0) {
    const rows = (await executor.execute(sql`
      SELECT 'user' AS type, u.id::text AS id, COALESCE(NULLIF(u.display_name, ''), u.name) AS name,
        u.name AS handle, u.retired_at AS gone_at, NULL::timestamptz AS server_gone_at
      FROM users AS u WHERE u.id = ANY(${sql.param(userIds)}::uuid[])
      UNION ALL
      SELECT 'agent' AS type, a.id::text AS id, COALESCE(NULLIF(a.display_name, ''), a.name) AS name,
        a.name AS handle, a.deleted_at AS gone_at, s.deleted_at AS server_gone_at
      FROM agents AS a JOIN servers AS s ON s.id = a.server_id WHERE a.id = ANY(${sql.param(agentIds)}::uuid[])
    `)).rows as Array<{ type: string; id: string; name: string | null; handle: string | null; gone_at: DbTimestamp | null; server_gone_at: DbTimestamp | null }>;
    for (const row of rows) {
      const key = `${row.type}:${row.id}`;
      // An agent's writer prints the name after `@`, where only a handle is one: its row carries the handle. A person's row reads the display name, as before.
      const name = reader.type === "agent" ? row.handle || row.name : row.name;
      if (name) names.set(key, name);
      const goneAt = row.gone_at === null ? null : new Date(row.gone_at);
      const isLive = row.type === "user"
        ? isLiveUserRow({ name: row.handle, retiredAt: goneAt })
        : isLiveAgentRow({ deletedAt: goneAt, serverDeletedAt: row.server_gone_at === null ? null : new Date(row.server_gone_at) });
      if (isLive) live.add(key);
    }
  }

  // An agent's row marks a name that is not a live account's own (agentNamedActorMarkField); a person's row never carries the key.
  const assignedByOf = (actor: Omit<TaskWaitingAssignedBy, "name">): TaskWaitingAssignedBy => {
    const key = `${actor.type}:${actor.id}`;
    const name = names.get(key) ?? null;
    return { ...actor, name, ...(reader.type === "agent" ? agentNamedActorMarkField({ name, live: live.has(key) }) : {}) };
  };

  for (const row of waiting) {
    const taskId = String(row.task_id);
    const event = handOver.get(taskId);
    const actor = event ? personOf(event) : null;
    const via: TaskWaitingVia = actor ? "assign" : event && isReader(event) ? "claim" : "system";
    // One folded line of at most AGENT_INBOX_PREVIEW_MAX_CHARS, as a preview: it is shown in agent prompts.
    const folded = actor && event?.reason ? agentInboxPreview(event.reason) : { preview: null, previewTruncated: false };
    out.set(taskId, {
      since: toIso(event?.created_at ?? row.claimed_at ?? row.updated_at),
      via,
      assignedBy: actor ? assignedByOf(actor) : null,
      reason: folded.preview,
      ...(folded.previewTruncated ? { reasonTruncated: true } : {}),
    });
  }
}

type HoldEvent = { task_id: string; seq: number | string; actor_type: string; actor_id: string | null; created_at: DbTimestamp; reason: string | null };
