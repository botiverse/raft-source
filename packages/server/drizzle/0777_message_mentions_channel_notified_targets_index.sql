-- A channel's notified mentions with their target (#wg-rbac:#114). When a
-- public channel goes private, channelService retireOutsiderMentionAdmissions
-- retires, inside the transaction that makes it private, the notified mentions
-- of everyone who is not a member. With idx_message_mentions_channel_notified
-- (channel_id, id) the statement fetched every notified candidate by primary key
-- before testing membership: at the incident's size (360 conversations, 1,882
-- notified rows, 941 candidates) 2.5 s cold on the production replica, 1.8 s of
-- it in those fetches (Ray 849cc967). This index carries target_type and
-- target_id, so the membership test runs on the index alone and the heap is read
-- only for the rows actually retired. About 7.3M rows on production; the
-- (channel_id, id) index is 369 MB, this one roughly 1.5x that.
--
-- Like 0772: built here only on a tiny table (tests, dev), by physical size.
-- On a larger one the migration only notes it, and db:migrate:deploy then runs
--   pnpm --filter @botiverse/raft-server db:create-device-session-key-indexes
-- (CREATE INDEX CONCURRENTLY IF NOT EXISTS, then indisvalid/indisready;
-- scripts/device-session-key-indexes.ts) before the post-migration index guard
-- (src/db/postMigrationIndexes.ts). Additive only: until it is built, the
-- statement runs on the (channel_id, id) index, which a later migration drops.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
DO $$
BEGIN
  IF pg_relation_size('public.message_mentions'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_message_mentions_channel_notified_targets" ON "message_mentions" USING btree ("channel_id","target_type","target_id","id") WHERE notified_at IS NOT NULL;
  ELSE
    RAISE NOTICE 'message_mentions is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_message_mentions_channel_notified_targets';
  END IF;
END
$$;
