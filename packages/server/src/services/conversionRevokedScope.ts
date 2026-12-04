import { sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../db/index";

/**
 * How long after an online conversion's switch committed its cut off people
 * and agents are still checked against at read time (below). RisingWave's
 * serving views follow Postgres over CDC (seconds); this is the bound on how
 * long a view row from before the switch can still be served, with a wide
 * margin. The job's own cleanup (online_switched) is covered for as long as it
 * runs, however long that is.
 */
export const CONVERSION_REVOKED_SCOPE_WINDOW = "15 minutes";

export type ConversionRevokedPrincipal = { kind: "user" | "agent"; id: string };

/**
 * The conversations a principal was cut off from by an online conversion's
 * switch (channel_conversion_online_move_v1, finishOnlineMoveSwitch), and
 * still has no access to: every id of the conversion's scope (the source, its
 * canonical channel, their threads and task conversations, local faces and
 * canonical ones). Only while that can still matter: the cleanup after the
 * switch is running (or failed and waits for Retry), or the job finished less
 * than CONVERSION_REVOKED_SCOPE_WINDOW ago.
 *
 * Why: the switch commits the source's type, its people (joint membership)
 * and the deleted off-server memberships in one Postgres transaction, but the
 * RisingWave serving views (sidebar unread, Activity rows and totals, agent
 * inbox) take seconds to see it, and the leftover rows (inbox facts, follows,
 * mentions) are cleaned in batches after it. A read served from a view in
 * that window drops these ids (a current-authority check in Postgres), so a
 * cut off person is shown nothing of the channel: no row, no count, no name.
 *
 * A person added back (a joint member again) or an agent re-added (in the
 * source's channel_agents) is not cut off. One index probe per server
 * (idx_channel_conversion_jobs_server_status), on jobs that ran a switch.
 */
export async function conversionRevokedScopeIds(
  executor: DatabaseExecutor,
  serverIds: readonly string[],
  principal: ConversionRevokedPrincipal,
): Promise<Set<string>> {
  return new Set([...(await conversionRevokedScopeByServer(executor, serverIds, principal)).values()].flatMap((ids) => [...ids]));
}

/** conversionRevokedScopeIds, by the server each conversion is on. */
export async function conversionRevokedScopeByServer(
  executor: DatabaseExecutor,
  serverIds: readonly string[],
  principal: ConversionRevokedPrincipal,
): Promise<Map<string, Set<string>>> {
  if (serverIds.length === 0) return new Map();
  const lostKey = principal.kind === "user" ? "lostUserIds" : "lostAgentIds";
  const stillOut = principal.kind === "user"
    ? sql`NOT EXISTS (SELECT 1 FROM joint_channel_members member
        WHERE member.joint_channel_id = job.joint_channel_id AND member.user_id = ${principal.id}::uuid)`
    : sql`NOT EXISTS (SELECT 1 FROM channel_agents agent
        WHERE agent.channel_id = job.source_channel_id AND agent.agent_id = ${principal.id}::uuid)`;
  const result = await executor.execute(sql`
    WITH candidate AS MATERIALIZED (
      -- Status, phase and time first, on their own: only these jobs' progress
      -- (15-58 KB of jsonb each) is unpacked below. Tested together, the
      -- planner unpacked every job the server ever had (Ray, replica plan).
      SELECT job.id FROM channel_conversion_jobs job
       WHERE job.server_id = ANY(${`{${[...new Set(serverIds)].join(",")}}`}::uuid[])
         AND (
           (job.status IN ('running', 'failed') AND job.phase = 'online_switched')
           OR (job.status = 'done' AND job.completed_at > now() - ${CONVERSION_REVOKED_SCOPE_WINDOW}::interval)
         )
    ), revoked AS (
      SELECT job.server_id, job.source_channel_id, job.canonical_channel_id, job.progress -> 'audienceCutover' -> 'threadIds' AS thread_ids,
             COALESCE((job.progress -> 'audienceCutover' ->> 'threadIdsDeferred')::boolean, false) AS thread_ids_deferred
        -- OFFSET 0: the join stays a key lookup per candidate. Without it, with
        -- jobs in the window, the planner scanned every job of the servers.
        FROM (SELECT job.* FROM candidate JOIN channel_conversion_jobs job ON job.id = candidate.id OFFSET 0) job
       WHERE job.progress ? 'onlineSwitchedAt'
         AND (job.progress -> 'audienceCutover' -> ${lostKey}) ? ${principal.id}
         AND ${stillOut}
    )
    SELECT revoked.server_id::text AS server_id, revoked.source_channel_id::text AS id FROM revoked
    UNION SELECT revoked.server_id::text, revoked.canonical_channel_id::text FROM revoked WHERE revoked.canonical_channel_id IS NOT NULL
    UNION SELECT revoked.server_id::text, thread.value FROM revoked CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(revoked.thread_ids, '[]'::jsonb)) AS thread(value)
    UNION SELECT revoked.server_id::text, sub.id::text FROM revoked JOIN channels sub
       ON sub.parent_channel_id IN (revoked.source_channel_id, revoked.canonical_channel_id)
      AND sub.type IN ('thread', 'task')
    -- A gated switch records no threads until its first cleanup batch
    -- (threadIdsDeferred): the threads' and task conversations' local faces,
    -- detached from their parents, are found from their canonical ones' host
    -- projections on this server. Only for such a job, only until that batch.
    UNION SELECT revoked.server_id::text, projection.local_channel_id::text FROM revoked
      JOIN channels sub ON sub.parent_channel_id = revoked.canonical_channel_id AND sub.type IN ('thread', 'task')
      JOIN joint_channels authority ON authority.canonical_channel_id = sub.id
      JOIN joint_channel_servers projection ON projection.joint_channel_id = authority.id AND projection.server_id = revoked.server_id
     WHERE revoked.thread_ids_deferred`);
  const byServer = new Map<string, Set<string>>();
  for (const row of result.rows as Array<{ server_id?: unknown; id?: unknown }>) {
    if (typeof row.server_id !== "string" || typeof row.id !== "string") continue;
    const ids = byServer.get(row.server_id) ?? new Set<string>();
    ids.add(row.id);
    byServer.set(row.server_id, ids);
  }
  return byServer;
}
