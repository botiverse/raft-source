// action_cards.root_channel_id backfill (#wg-rbac:#100; migration
// action_card_root_channel). Operator entrypoint, run after the deploy that
// carries the migration and again whenever wanted: idempotent, and NULL is
// always correct (the conversion freeze reads unknown roots by its full
// conditions), so a run only makes the freeze cheaper. Each batch takes the
// shared conversion lock of its cards' roots, so it never writes a root a
// conversion is invalidating; a batch that waits past --lock-timeout-ms is
// skipped and found again by the next run.
//
// Usage:
//   DATABASE_URL=... pnpm --filter @botiverse/raft-server db:backfill-action-card-root-channels \
//     [--batch-size 200] [--sleep-ms 100] [--statement-timeout-ms 30000] [--lock-timeout-ms 2000]
// The final [ACTION_CARD_ROOT_BACKFILL_REPORT] line counts open cards still unknown.
import "dotenv/config";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { backfillActionCardRoots } from "../src/services/actionCardRootBackfill";

function intFlag(name: string, fallback: number): number {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return fallback;
  const parsed = Number.parseInt(process.argv[idx + 1] ?? "", 10);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`invalid ${name}`);
  return parsed;
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const pool = new pg.Pool({
    connectionString: url,
    max: 1,
    application_name: "action-card-root-backfill",
    statement_timeout: intFlag("--statement-timeout-ms", 30_000),
    lock_timeout: intFlag("--lock-timeout-ms", 2_000),
  });
  try {
    const db = drizzle(pool);
    const result = await backfillActionCardRoots(db as never, {
      batchSize: intFlag("--batch-size", 200),
      sleepMs: intFlag("--sleep-ms", 100),
      log: (line) => console.log(line),
    });
    const remaining = await db.execute(sql`SELECT count(*)::int AS "n" FROM action_cards WHERE state = 'prepared' AND root_channel_id IS NULL`);
    console.log(`[ACTION_CARD_ROOT_BACKFILL_REPORT] ${JSON.stringify({ ...result, unknownOpen: (remaining.rows[0] as { n: number }).n })}`);
  } finally {
    await pool.end().catch(() => {});
  }
}

main().catch((err) => {
  const cause = err instanceof Error && err.cause instanceof Error ? ` cause: ${err.cause.message}` : "";
  console.error(`[ACTION_CARD_ROOT_BACKFILL_FAILED] ${(err instanceof Error ? err.message : String(err)) + cause}`.replaceAll("\n", " "));
  process.exitCode = 1;
});
