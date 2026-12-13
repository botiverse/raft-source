import { sql } from "drizzle-orm";
import { getDb } from "../db/index";

/** Sweep expired revisions in bounded batches using the expiry index. */
export async function pruneExpiredMessageRevisions(): Promise<number> {
  const db = getDb();
  let total = 0;
  for (let batch = 0; batch < 20; batch++) {
    const deleted = await db.execute(sql`
      DELETE FROM message_revisions r USING (
        SELECT message_id, revision FROM message_revisions
        WHERE created_at <= now() - interval '30 days' ORDER BY created_at
        LIMIT 500 FOR UPDATE SKIP LOCKED
      ) expired WHERE r.message_id = expired.message_id AND r.revision = expired.revision`);
    total += deleted.rowCount ?? 0;
    if ((deleted.rowCount ?? 0) < 500) break;
  }
  return total;
}
