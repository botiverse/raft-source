// change_log_message_xid_idx: `message` change rows by message id and xid, for
// socket `sync:resume`'s refresh arm (services/syncResumeRefresh.ts): "which
// of these held messages changed in [S, H)" is up to 200 id probes, each a
// short xid range, instead of a walk of every message row since S.
//
// change_log is partitioned by day (migration change_log), and CREATE INDEX
// CONCURRENTLY does not run on a partitioned parent. So, as PostgreSQL
// documents for partitioned tables:
//   1. the migration change_log_message_xid_index creates the parent index ON
//      ONLY change_log (it starts invalid), and builds and ATTACHes the index
//      of each small partition in its transaction (tests, dev, and the empty
//      days created ahead);
//   2. db:create-change-log-message-index (this module's
//      ensureChangeLogMessageIndex; db:migrate:deploy runs it after the
//      migrations) builds each remaining partition's index CONCURRENTLY and
//      ATTACHes it. Once every partition has one, PostgreSQL marks the parent
//      valid; the post-migration index guard checks that.
// A partition change_log_maintain creates later (CREATE TABLE ... LIKE, then
// ATTACH PARTITION) gets its own copy of the index from the ATTACH, attached
// to the parent: nothing else builds it (changeLogMessageIndex.db.test.ts).
//
// Shared by the script, the post-migration index catalog and the tests, so
// they cannot drift.

export const CHANGE_LOG_MESSAGE_INDEX = {
  name: "change_log_message_xid_idx",
  table: "change_log",
  unique: false,
  columns: ["entity_id", "xid"],
  predicate: "(entity = 'message'::text)",
} as const;

/** The index of one partition: `<partition>_message_xid_idx`. */
export function changeLogMessagePartitionIndexName(partition: string): string {
  return `${partition}_message_xid_idx`;
}

// Partition names change_log_maintain (and migration change_log) create; any
// other name is reported, never interpolated.
const PARTITION_NAME_RE = /^change_log_(?:p[0-9]{8}|default)$/;

type Query = (text: string) => Promise<{ rows: Record<string, unknown>[] }>;

/** change_log's partitions whose index is not attached to the parent index yet. */
export const CHANGE_LOG_PARTITIONS_WITHOUT_MESSAGE_INDEX_SQL = `
  SELECT c.relname AS partition
  FROM pg_catalog.pg_inherits i
  JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
  WHERE i.inhparent = 'public.change_log'::regclass
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_inherits ii
      JOIN pg_catalog.pg_index x ON x.indexrelid = ii.inhrelid
      WHERE ii.inhparent = 'public.${CHANGE_LOG_MESSAGE_INDEX.name}'::regclass AND x.indrelid = c.oid
    )
  ORDER BY c.relname`;

export interface ChangeLogMessageIndexOutcome {
  /** Partitions whose index this run built (or rebuilt) and attached. */
  built: string[];
  /** Partitions with an unexpected name, left alone (the parent stays invalid). */
  skipped: string[];
  /** The parent index is valid: every partition has its index attached. */
  valid: boolean;
}

/**
 * Builds and attaches every missing partition index CONCURRENTLY. `query` must
 * run each statement on its own, outside a transaction (a pool client).
 * Idempotent: with nothing missing it is two catalog reads.
 */
export async function ensureChangeLogMessageIndex(query: Query, log: (line: string) => void = () => {}): Promise<ChangeLogMessageIndexOutcome> {
  const parent = CHANGE_LOG_MESSAGE_INDEX.name;
  // The migration made it; a database restored without it gets it here (a catalog-only statement).
  await query(`CREATE INDEX IF NOT EXISTS ${parent} ON ONLY public.change_log (entity_id, xid) WHERE entity = 'message'`);
  const built: string[] = [];
  const skipped: string[] = [];
  for (const row of (await query(CHANGE_LOG_PARTITIONS_WITHOUT_MESSAGE_INDEX_SQL)).rows) {
    const partition = String(row.partition);
    if (!PARTITION_NAME_RE.test(partition)) {
      skipped.push(partition);
      log(`skipping change_log partition with an unexpected name: ${partition}`);
      continue;
    }
    const index = changeLogMessagePartitionIndexName(partition);
    // An earlier interrupted build leaves an invalid index of that name: drop it and build again.
    const existing = (await query(`
      SELECT x.indisvalid AS valid FROM pg_catalog.pg_index x
      WHERE x.indexrelid = to_regclass('public.${index}')`)).rows[0];
    if (existing && existing.valid !== true) {
      log(`${index} is invalid; dropping it concurrently to rebuild it`);
      await query(`DROP INDEX CONCURRENTLY IF EXISTS public.${index}`);
    }
    log(`building ${index} concurrently`);
    await query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${index} ON public.${partition} (entity_id, xid) WHERE entity = 'message'`);
    await query(`ALTER INDEX public.${parent} ATTACH PARTITION public.${index}`);
    built.push(partition);
  }
  const status = (await query(`
    SELECT x.indisvalid AS valid FROM pg_catalog.pg_index x
    WHERE x.indexrelid = 'public.${parent}'::regclass`)).rows[0];
  return { built, skipped, valid: status?.valid === true };
}
