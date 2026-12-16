// sync:resume's refresh arm (#triage:#853; contract in socket/syncResume.ts).
//
// A message the client already holds that changed while it was not listening
// (a reaction, an edit or delete, a card update, a preview) has no new seq, so
// the page and late arms never return it. Each such change writes one
// `message` change_log row (messageChangeLog.ts; every message:updated
// producer names its writer in messageRealtimeProducerRegistry.ts). The client
// sends the ids it holds (`refreshIds`) with its round's since-horizon S; the
// rows with S <= xid < H (H: this resume's horizon) name the ones that
// changed, and each is rebuilt as the viewer's message list shows it
// (readVisibleMessageRow), or left out when the viewer can no longer read it.
// A change still running at H has xid >= H and comes on the next round, whose
// since-horizon is H.
//
// A since-horizon above H (a restored or failed-over database starts its
// xids lower) is `unavailable` too, never an empty answer.
//
// Retention: change_log keeps about 8 days. When S is older than every
// retained row, rows in [S, oldest) may have been dropped, so "none changed"
// cannot be told from "the log no longer knows": the answer is `unavailable`
// and the client re-reads the windows of the lists it holds. The same floor
// rule as GET /api/sync/changes' too_old (services/syncChanges.ts): an empty
// log is not a dropped one.

import { sql } from "drizzle-orm";
import { getDb } from "../db/index";
import { mapWithConcurrency } from "../lib/mapWithConcurrency";
import { readVisibleMessageRow } from "../routes/messages";
import type { ServerId } from "@botiverse/raft-shared";
import type { SyncHorizon } from "./syncHorizon";

/** The most ids one resume may ask to refresh (cap, as heldIds). */
export const SYNC_REFRESH_IDS_CAP = 200;

/** Messages rebuilt at once (each runs its own access check and read), as routes/sync.ts. */
const REFRESH_ROW_CONCURRENCY = 4;

/** One refreshed message: the viewer's message list row (readVisibleMessageRow). */
export type SyncResumeRefreshRow = NonNullable<Awaited<ReturnType<typeof readVisibleMessageRow>>>;

export type SyncResumeRefresh =
  | { unavailable: true; changedCount: 0; updated: [] }
  | { unavailable: false; changedCount: number; updated: SyncResumeRefreshRow[] };

/**
 * The ids among `ids` with a `message` change row in [since, until), or
 * `unavailable` when `since` is older than every retained change row. One
 * statement: the floor (min xid) and the hits (change_log_message_xid_idx).
 */
export async function readChangedMessageIds(input: { ids: readonly string[]; since: SyncHorizon; until: SyncHorizon }): Promise<{ unavailable: boolean; ids: string[] }> {
  if (input.ids.length === 0) return { unavailable: false, ids: [] };
  // A since-horizon above this read's horizon (a restored or failed-over
  // database, whose xids start lower, or a forged one): the range is empty,
  // and "nothing changed" could not be trusted.
  if (BigInt(input.since) > BigInt(input.until)) return { unavailable: true, ids: [] };
  // Ids are validated UUIDs (parseSyncHeldIds), so the array literal is safe.
  const ids = sql`${`{${input.ids.join(",")}}`}::text[]`;
  const result = await getDb().execute(sql`
    WITH floor AS MATERIALIZED (SELECT min(x.xid) AS min_xid FROM public.change_log x)
    SELECT
      (SELECT min_xid FROM floor)::text AS min_xid,
      ARRAY(
        SELECT DISTINCT c.entity_id FROM public.change_log c
        WHERE c.entity = 'message' AND c.entity_id = ANY(${ids})
          AND c.xid >= ${input.since}::xid8 AND c.xid < ${input.until}::xid8
      ) AS ids
  `);
  const row = result.rows[0] as { min_xid?: string | null; ids?: string[] | null } | undefined;
  const minXid = row?.min_xid ?? null;
  if (minXid !== null && BigInt(input.since) < BigInt(minXid)) return { unavailable: true, ids: [] };
  return { unavailable: false, ids: row?.ids ?? [] };
}

/** The refresh arm: the changed held messages, each as `userId`'s message list row. */
export async function readSyncResumeRefresh(input: {
  ids: readonly string[];
  since: SyncHorizon;
  until: SyncHorizon;
  userId: string;
  serverId: ServerId;
  /** Ids this response already carries (the late arm): not sent twice. */
  alreadySent: ReadonlySet<string>;
}): Promise<SyncResumeRefresh> {
  const changed = await readChangedMessageIds(input);
  if (changed.unavailable) return { unavailable: true, changedCount: 0, updated: [] };
  const pending = changed.ids.filter((id) => !input.alreadySent.has(id));
  const rows = new Map<string, SyncResumeRefreshRow>();
  await mapWithConcurrency(pending, REFRESH_ROW_CONCURRENCY, async (id) => {
    const row = await readVisibleMessageRow(id, input.userId, input.serverId);
    if (row) rows.set(id, row);
  });
  // The client's order (visible lists first), not the read's.
  const updated = input.ids.flatMap((id) => { const row = rows.get(id); return row ? [row] : []; });
  return { unavailable: false, changedCount: changed.ids.length, updated };
}
