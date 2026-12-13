-- Phase 2b quarantine GC sibling lookup (#raft-architecture:#56):
-- `enqueueUnheldObjectsForQuarantineGcWithExecutor` and the one-off unheld
-- backfill script check for non-deleted sibling objects sharing a physical
-- storage_key or thumbnail_key before deleting bytes. `storage_key` already
-- has `idx_attachment_objects_storage_key`; this partial index backs the split
-- `thumbnail_key IN (...)` query so deletions never sequential-scan while
-- holding FOR UPDATE row locks.
--
-- attachment_objects can be large: like 0886, the index is built here only on a
-- tiny table (tests, dev), by physical size. On a larger one the migration
-- only notes it, and db:migrate:deploy then runs
--   pnpm --filter @botiverse/raft-server db:create-device-session-key-indexes
-- (CREATE INDEX CONCURRENTLY IF NOT EXISTS, then indisvalid/indisready;
-- scripts/device-session-key-indexes.ts) before the post-migration index guard.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
DO $$
BEGIN
  IF pg_relation_size('public.attachment_objects'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_attachment_objects_thumbnail_key" ON "attachment_objects" USING btree ("thumbnail_key") WHERE thumbnail_key is not null;
  ELSE
    RAISE NOTICE 'attachment_objects is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_attachment_objects_thumbnail_key';
  END IF;
END
$$;
