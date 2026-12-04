import { and, asc, eq, gte, sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { paidLifecycleJourneys as journeys, paidLifecycleSyncEvents as events } from "../db/schema";
import { diagnosePaidLifecycleUser } from "./paidLifecycleService";

/** Bounded, aggregate-only operator read. No scheduler and no write path.
 * Event counts overlap: a journey can become pending, succeed, and become
 * pending again in one window. They are not a partition or a net-change claim.
 */
export async function summarizePaidLifecycleDiagnostics(input: {
  since: Date;
  limit?: number;
  readProvider?: boolean;
}) {
  const startedAt = new Date();
  const limit = input.limit ?? 25;
  if (!Number.isFinite(input.since.getTime()) || input.since >= startedAt
    || startedAt.getTime() - input.since.getTime() > 28 * 86400_000
    || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("PAID_DIAGNOSTIC_RANGE_INVALID");
  const snapshot = await getDb().transaction(async tx => {
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
    await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
    const clock = await tx.execute<{ observedAt: string }>(sql`SELECT transaction_timestamp()::text AS "observedAt"`);
    const pending = await tx.select({ userId: journeys.userId }).from(journeys)
      .where(eq(journeys.needsSync, true)).orderBy(asc(journeys.userId)).limit(limit + 1);
    const history = await tx.select({ journeyId: events.journeyId, kind: events.kind }).from(events)
      .where(and(gte(events.createdAt, input.since), sql`${events.createdAt} <= transaction_timestamp()`)).limit(5001);
    return { pending, history, observedAt: clock.rows[0].observedAt };
  });
  const categories: Record<string, number> = {};
  const errors: Record<string, number> = {};
  let matched = 0, mismatched = 0, unknown = 0, startUnknown = 0, pendingBeforeWindow = 0, disappeared = 0;
  const providerReadTimes: string[] = [];
  for (const { userId } of snapshot.pending.slice(0, limit)) {
    const row = await diagnosePaidLifecycleUser(userId, input.readProvider ?? false);
    if (!row) { disappeared++; continue; }
    categories[row.impact] = (categories[row.impact] ?? 0) + 1;
    if (row.valuesMatch === true) matched++;
    else if (row.valuesMatch === false) mismatched++;
    else unknown++;
    if (row.providerError) errors[row.providerError] = (errors[row.providerError] ?? 0) + 1;
    if (row.providerReadAt) providerReadTimes.push(row.providerReadAt.toISOString());
    if (!row.firstPendingAt && row.needsSync) startUnknown++;
    else if (row.firstPendingAt && row.firstPendingAt < input.since && row.needsSync) pendingBeforeWindow++;
  }
  const history = snapshot.history.slice(0, 5000);
  const people = (kind: string) => new Set(history.filter(e => e.kind === kind).map(e => e.journeyId)).size;
  return {
    startedAt,
    finishedAt: new Date(),
    pendingRowsSelected: Math.min(snapshot.pending.length, limit),
    pendingSelectionComplete: snapshot.pending.length <= limit,
    disappearedBetweenReads: disappeared,
    impactCounts: categories,
    propertyComparison: { requested: input.readProvider ?? false,
      complete: Boolean(input.readProvider) && unknown === 0 && disappeared === 0 && snapshot.pending.length <= limit,
      matched, mismatched, unknown, errors,
      firstProviderReadAt: providerReadTimes[0] ?? null, lastProviderReadAt: providerReadTimes.at(-1) ?? null },
    pendingAge: { knownPendingBeforeWindow: pendingBeforeWindow, unknownStart: startUnknown },
    recordedChanges: { since: input.since, through: snapshot.observedAt, complete: snapshot.history.length <= 5000,
      rowsExamined: history.length, newlyPending: people("pending_started"), succeeded: people("success"),
      attempted: people("attempt"), stopped: people("stopped"), categoriesMayOverlap: true },
    atomicComparison: false,
    historicalCoverage: "Only events recorded after instrumentation; missing older history is unknown, not zero.",
    writes: 0,
    sends: 0,
  };
}
