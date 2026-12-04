// The `machine` entity of the change log (0455_change_log_machines_sidebar.sql)
// for an online/offline transition.
//
// Online status lives in Redis (the owner replica, the status version) and in
// the owner replica's memory, not in `daemons`, so 0455's triggers never see it
// change (only a first connect, through first_connected_at), and a client that
// missed the `machine:status` push (the app in the background) would read
// nothing about it from GET /api/sync/changes. The orchestrator writes one row
// here for each transition it pushes (agentOrchestrator.ts: online in
// registerMachine, offline in the disconnect projection), after the status
// version bump and the push. GET /api/sync/changes rebuilds the machine's list
// row at the pull (buildMachineList, live status included) and keeps one row
// per machine, so the pull carries the status the machine has then.
//
// A machine whose replica died with its socket open goes offline when its
// owner key expires, and nothing here runs: the clients' 10-minute status
// reconcile and a full reload (a reset, an expired cursor) cover it.
//
// The row is the daemons trigger's: scope the machine's server, entity
// `machine`, id the machine id, op `upsert`, through the log's single writer
// `public.change_log_add`. Best effort: the push has already gone out and
// never fails with it; a failed write is logged, and sync clients see that
// change only at their next reload.

import { sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { serializeErrorForLog } from "../tracing/safeErrorLog";

/** One `machine` upsert row for `machineId` in its server's scope. Never throws. */
export async function logMachineStatusChanged(input: { serverId: string; machineId: string }): Promise<void> {
  try {
    await getDb().execute(sql`
      SELECT public.change_log_add(${input.serverId}::uuid, 'server', ${input.serverId}::uuid, NULL, 'machine', ${input.machineId}, 'upsert')
    `);
  } catch (err) {
    console.warn(`[Machine ${input.machineId}] Status change not logged for sync; clients see it at their next reload:`, serializeErrorForLog(err));
  }
}
