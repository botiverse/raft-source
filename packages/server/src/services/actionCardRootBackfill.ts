import { sql } from "drizzle-orm";
import type { DatabaseExecutor, DatabaseTransaction } from "../db/index";
import { actionCardRootForInsertSql, lockActionCardConversionScopes, type ActionCardConversionScope } from "./actionCardConversionService";

/**
 * Fills in action_cards.root_channel_id for open cards that have none
 * (#wg-rbac:#100): those posted before the column, by an older server, while
 * a conversion of their channel was active, or cleared by a conversion start.
 * NULL is always correct (the conversion freeze reads it by its full
 * conditions); a value only makes the freeze cheaper. So a card is filled in
 * only as a writer would be: in a transaction holding the shared conversion
 * lock of its root, under the root's own server, with the root computed again
 * in the UPDATE and no conversion of it active (actionCardRootForInsertSql).
 * A conversion start or rollback holds that lock exclusively and clears the
 * channel's roots before it moves anything, so a batch either commits before
 * it (and the start clears what it wrote) or runs after it and sees the job.
 *
 * Keyset by card id over open cards with no root; a card that stays NULL (a
 * conversion is active, a detached thread) is passed and found again by the
 * next run. A batch whose lock wait passes the session's lock_timeout (a
 * conversion holds it) is skipped, not retried: the next run finds it again.
 * Run by an operator (db:backfill-action-card-root-channels), not by deploys.
 */
export async function backfillActionCardRoots(
  db: { transaction<T>(fn: (tx: DatabaseTransaction) => Promise<T>): Promise<T> },
  options: { batchSize?: number; sleepMs?: number; log?: (line: string) => void } = {},
): Promise<{ batches: number; scanned: number; filled: number; skipped: number }> {
  const batchSize = options.batchSize ?? 200;
  let afterId: string | null = null;
  let batches = 0;
  let scanned = 0;
  let filled = 0;
  let skipped = 0;
  for (;;) {
    const rows = await db.transaction((tx) => readBatch(tx, afterId, batchSize));
    if (rows.length === 0) break;
    batches += 1;
    scanned += rows.length;
    afterId = rows[rows.length - 1]!.id;
    try {
      const batchFilled = await db.transaction((tx) => fillBatch(tx, rows));
      filled += batchFilled;
      options.log?.(`[ACTION_CARD_ROOT_BACKFILL_BATCH] scanned=${rows.length} filled=${batchFilled} last_id=${afterId}`);
    } catch (error) {
      if (!isLockNotAvailable(error)) throw error;
      skipped += rows.length;
      options.log?.(`[ACTION_CARD_ROOT_BACKFILL_SKIPPED] scanned=${rows.length} reason=conversion lock held last_id=${afterId}`);
    }
    if (rows.length < batchSize) break;
    if (options.sleepMs) await new Promise((resolve) => setTimeout(resolve, options.sleepMs));
  }
  return { batches, scanned, filled, skipped };
}

function isLockNotAvailable(error: unknown): boolean {
  for (let current: unknown = error; current; current = (current as { cause?: unknown }).cause) {
    if ((current as { code?: unknown }).code === "55P03") return true;
  }
  return false;
}

type BatchRow = { id: string; serverId: string | null; channelId: string | null; type: string | null };

async function readBatch(tx: DatabaseExecutor, afterId: string | null, batchSize: number): Promise<BatchRow[]> {
  const candidates = await tx.execute(sql`
    SELECT card.id::text AS "id", root.server_id::text AS "serverId", root.id::text AS "channelId", root.type::text AS "type"
      FROM action_cards card
      JOIN messages message ON message.id = card.message_id
      LEFT JOIN channels carrier ON carrier.id = message.channel_id
      LEFT JOIN messages parent_message
        ON carrier.type = 'thread' AND parent_message.id = carrier.parent_message_id
      LEFT JOIN channels root ON root.id = CASE carrier.type
        WHEN 'thread' THEN parent_message.channel_id
        WHEN 'task' THEN carrier.parent_channel_id
        ELSE carrier.id
      END
     WHERE card.state = 'prepared'
       AND card.root_channel_id IS NULL
       ${afterId ? sql`AND card.id > ${afterId}::uuid` : sql``}
     ORDER BY card.id
     LIMIT ${batchSize}
  `);
  return candidates.rows as BatchRow[];
}

async function fillBatch(tx: DatabaseExecutor, rows: readonly BatchRow[]): Promise<number> {
  const scopes: ActionCardConversionScope[] = rows.flatMap((row) =>
    row.serverId && row.channelId && row.type !== "dm" ? [{ serverId: row.serverId, channelId: row.channelId }] : []);
  const locked = await lockActionCardConversionScopes(tx, scopes);
  const updated = await tx.execute(sql`
    UPDATE action_cards card
       SET root_channel_id = ${actionCardRootForInsertSql(sql`message.channel_id`, locked)}
      FROM messages message
     WHERE message.id = card.message_id
       AND card.id IN (${sql.join(rows.map((row) => sql`${row.id}::uuid`), sql`, `)})
       AND card.state = 'prepared'
       AND card.root_channel_id IS NULL
       AND ${actionCardRootForInsertSql(sql`message.channel_id`, locked)} IS NOT NULL
    RETURNING card.id
  `);
  return updated.rows.length;
}
