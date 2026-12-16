-- schema-snapshot: unchanged (change_log is not in schema.ts)
-- change_log_message_xid_idx: `message` change rows by message id and xid,
-- for socket sync:resume's refresh arm (#triage:#853;
-- src/db/changeLogMessageIndex.ts has the whole contract).
--
-- change_log is partitioned by day, and CREATE INDEX CONCURRENTLY does not run
-- on a partitioned parent. So this creates the parent index ON ONLY
-- change_log (a catalog entry; it starts invalid), then builds and ATTACHes
-- the index of each partition that is small (at most 1 MB: tests, dev, the
-- empty days created ahead) in this transaction. The rest (production's
-- current days) are built CONCURRENTLY by db:create-change-log-message-index,
-- which db:migrate:deploy runs after the migrations; once every partition's
-- index is attached, PostgreSQL marks the parent valid, and the post-migration
-- index guard checks that. Partitions change_log_maintain attaches later get
-- the index from the ATTACH.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '60s';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS change_log_message_xid_idx ON ONLY public.change_log (entity_id, xid) WHERE entity = 'message';--> statement-breakpoint
DO $change_log_message_xid_idx$
DECLARE
  part record;
  idx text;
BEGIN
  FOR part IN
    SELECT c.oid, c.relname
    FROM pg_catalog.pg_inherits i
    JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'public.change_log'::regclass
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_inherits ii
        JOIN pg_catalog.pg_index x ON x.indexrelid = ii.inhrelid
        WHERE ii.inhparent = 'public.change_log_message_xid_idx'::regclass AND x.indrelid = c.oid
      )
    ORDER BY c.relname
  LOOP
    IF pg_catalog.pg_total_relation_size(part.oid) <= 1048576 THEN
      idx := part.relname || '_message_xid_idx';
      EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (entity_id, xid) WHERE entity = %L', idx, part.relname, 'message');
      EXECUTE format('ALTER INDEX public.change_log_message_xid_idx ATTACH PARTITION public.%I', idx);
    ELSE
      RAISE NOTICE 'change_log partition % is large: db:create-change-log-message-index builds its index (CONCURRENTLY)', part.relname;
    END IF;
  END LOOP;
END
$change_log_message_xid_idx$;
