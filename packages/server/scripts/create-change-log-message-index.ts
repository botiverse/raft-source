#!/usr/bin/env -S node --import @oxc-node/core/register
import "dotenv/config";
import { createPool } from "./channels-task-conversation-indexes";
import { ensureChangeLogMessageIndex } from "../src/db/changeLogMessageIndex";

// db:migrate:deploy runs this after the migrations and before the
// post-migration index guard. The migration change_log_message_xid_index
// creates change_log_message_xid_idx ON ONLY the partitioned change_log and
// builds the small partitions' indexes; this builds each remaining
// partition's CONCURRENTLY and ATTACHes it (src/db/changeLogMessageIndex.ts).
// Idempotent: once every partition has its index, a rerun is catalog reads.
// Run it against the DIRECT (non "-pooler") DATABASE_URL: timeouts are
// session-level set_config.
const STATEMENT_TIMEOUT = process.env.CHANGE_LOG_MESSAGE_INDEX_STATEMENT_TIMEOUT?.trim() || "30min";
const LOCK_TIMEOUT = process.env.CHANGE_LOG_MESSAGE_INDEX_LOCK_TIMEOUT?.trim() || "30s";

async function main() {
  const pool = createPool();
  const client = await pool.connect();
  try {
    const table = await client.query<{ exists: boolean }>("SELECT to_regclass('public.change_log') IS NOT NULL AS exists");
    // A deploy test's own migrations folder may predate the table; the
    // post-migration index check still guards a real deploy.
    if (table.rows[0]?.exists !== true) {
      console.log("[CHANGE_LOG_MESSAGE_INDEX_SKIPPED] reason=change_log absent");
      return;
    }
    await client.query("SELECT set_config('statement_timeout', $1, false)", [STATEMENT_TIMEOUT]);
    await client.query("SELECT set_config('lock_timeout', $1, false)", [LOCK_TIMEOUT]);
    const outcome = await ensureChangeLogMessageIndex((text) => client.query(text), (line) => console.error(line));
    console.error(`[CHANGE_LOG_MESSAGE_INDEX] built=${outcome.built.length} skipped=${outcome.skipped.length} valid=${outcome.valid ? 1 : 0}`);
    if (!outcome.valid) throw new Error("change_log_message_xid_idx is still invalid");
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
