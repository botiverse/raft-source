-- A channel's upload reservations and transfer intents, by channel_id. The
-- online move's mover (services/channelConversionOnlineMover.ts) moves a
-- channel's rows of both tables in every batch; no index led with
-- channel_id, so each batch scanned both tables (about 520k rows each on
-- production: 7.9 s cold, about 350 ms warm, per statement).
--
-- Like 0741: built here only on a tiny table (tests, dev), by physical size.
-- On a larger one the migration only notes it, and db:migrate:deploy then runs
--   pnpm --filter @botiverse/raft-server db:create-device-session-key-indexes
-- (CREATE INDEX CONCURRENTLY IF NOT EXISTS, then indisvalid/indisready;
-- scripts/device-session-key-indexes.ts) before the post-migration index guard
-- (src/db/postMigrationIndexes.ts). Additive only: until they are built, the
-- mover scans as before.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
DO $$
BEGIN
  IF pg_relation_size('public.attachment_upload_reservations'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_attachment_upload_reservations_channel" ON "attachment_upload_reservations" USING btree ("channel_id");
  ELSE
    RAISE NOTICE 'attachment_upload_reservations is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_attachment_upload_reservations_channel';
  END IF;
  IF pg_relation_size('public.attachment_transfer_intents'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_attachment_transfer_intents_channel" ON "attachment_transfer_intents" USING btree ("channel_id");
  ELSE
    RAISE NOTICE 'attachment_transfer_intents is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_attachment_transfer_intents_channel';
  END IF;
END
$$;
