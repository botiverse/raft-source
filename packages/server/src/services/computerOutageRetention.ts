import { sql, type SQL } from "drizzle-orm";
import { currentDate } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { computerOutageOccurrences } from "../db/schema";
import { recordTraceEvent } from "../tracing/semanticTrace";

/**
 * Every unplanned Computer disconnect opens a computer_outage_occurrences row,
 * closed (`recovered` or `suppressed`) when it ends; nothing removed closed
 * rows, ~3.1M rows / 2.6 GB on production (2026-11-20), ~40k more a day.
 * Nothing reads a closed row: the notifier and readiness read open ones
 * (`pending`, `notified`) or one by id. Its only effect is the
 * idx_computer_outage_occurrences_epoch dedupe of a repeated offline for the
 * same connection epoch, and an epoch is one connection, so after this many
 * days a closed row is deleted. An open row never is, however old.
 */
export const COMPUTER_OUTAGE_RETENTION_DAYS = 30;
export const COMPUTER_OUTAGE_RETENTION_BATCH_SIZE = 500;
/** One hourly tick stops starting batches after this long. */
export const COMPUTER_OUTAGE_RETENTION_BUDGET_MS = 20_000;
/** Pause between batches, so outage writes to the table interleave. */
export const COMPUTER_OUTAGE_RETENTION_PAUSE_MS = 100;

export type ComputerOutageRetentionResult = {
  deletedRecovered: number;
  deletedSuppressed: number;
  batches: number;
  durationMs: number;
  yielded: boolean;
};

type ClosedState = "recovered" | "suppressed";

/**
 * The state as a literal, not a bind parameter, so a prepared statement's
 * generic plan still takes a range of idx_computer_outage_occurrences_due.
 */
const STATE_LITERAL: Record<ClosedState, SQL> = {
  recovered: sql`'recovered'`,
  suppressed: sql`'suppressed'`,
};

/**
 * The hourly maintenance (server.ts, `prune_closed_computer_outage_occurrences`):
 * delete closed occurrences whose `notify_after` is over the retention window
 * ago, in small batches (by the locked rows' ctid: no second lookup through
 * the random-uuid primary key) until both states run out or the time budget
 * does. idx_computer_outage_occurrences_due (state, notify_after) leads with
 * the state, so each batch reads one state's oldest rows; the two states take
 * turns batch by batch so neither backlog starves the other.
 *
 * One replica claims each maintenance cycle (maintenanceCycle.ts). Each batch
 * also takes a transaction advisory lock first, and a run that finds it held
 * stops (`yielded`), so a run outliving its claim, or a manual run, never
 * overlaps another.
 */
export async function pruneClosedComputerOutageOccurrences(opts: {
  now?: Date;
  batchSize?: number;
  budgetMs?: number;
  pauseMs?: number;
} = {}): Promise<ComputerOutageRetentionResult> {
  const now = opts.now ?? currentDate();
  const cutoff = new Date(now.getTime() - COMPUTER_OUTAGE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const batchSize = opts.batchSize ?? COMPUTER_OUTAGE_RETENTION_BATCH_SIZE;
  const budgetMs = opts.budgetMs ?? COMPUTER_OUTAGE_RETENTION_BUDGET_MS;
  const pauseMs = opts.pauseMs ?? COMPUTER_OUTAGE_RETENTION_PAUSE_MS;
  const startedAt = Date.now();
  const deletedBy: Record<ClosedState, number> = { recovered: 0, suppressed: 0 };
  const pending: ClosedState[] = ["recovered", "suppressed"];
  let turn = 0;
  let batches = 0;
  let yielded = false;
  try {
    while (pending.length > 0) {
      const state = pending[turn % pending.length]!;
      const ids = await getDb().transaction(async (tx) => {
        const lock = await tx.execute<{ locked: boolean }>(
          sql`SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('computer_outage_occurrences.retention')) AS locked`,
        );
        if (!lock.rows[0]?.locked) return null;
        const result = await tx.execute<{ id: string }>(sql`
          DELETE FROM ${computerOutageOccurrences}
          WHERE ctid = ANY(ARRAY(
            SELECT occurrence.ctid FROM ${computerOutageOccurrences} occurrence
            WHERE occurrence.state = ${STATE_LITERAL[state]}
              AND occurrence.notify_after < ${cutoff}
            ORDER BY occurrence.notify_after
            LIMIT ${batchSize}
            FOR UPDATE SKIP LOCKED))
          RETURNING id`);
        return result.rows;
      });
      if (!ids) {
        yielded = true;
        break;
      }
      batches += 1;
      deletedBy[state] += ids.length;
      if (ids.length < batchSize) pending.splice(pending.indexOf(state), 1);
      else turn += 1;
      if (pending.length === 0 || Date.now() - startedAt >= budgetMs) break;
      if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  } finally {
    recordTraceEvent("computer_outage_occurrences.retention", {
      event_kind: "computer_outage_occurrences_retention",
      deleted_recovered: deletedBy.recovered,
      deleted_suppressed: deletedBy.suppressed,
      batches,
      yielded,
      duration_ms: Date.now() - startedAt,
    });
  }
  return {
    deletedRecovered: deletedBy.recovered,
    deletedSuppressed: deletedBy.suppressed,
    batches,
    durationMs: Date.now() - startedAt,
    yielded,
  };
}
