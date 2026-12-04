-- A channel's notified mentions, by channel_id (#wg-rbac:#114). When a public
-- channel goes private, channelService retireOutsiderMentionAdmissions looks
-- up, per conversation of the channel, the mentions whose notified_at is set.
-- idx_message_mentions_channel (channel_id, message_id) finds every mention of
-- the conversation and fetches each heap row to test notified_at: at the
-- incident's size (360 conversations, about 76k mentions, 1,882 notified) 2.75 s
-- cold on the production replica, 20k heap blocks. This partial index holds the
-- notified rows only, with the id, so the lookup is an index-only scan over them
-- (Ray 28c1252d). About 7.3M rows on production, roughly 330 MB.
--
-- Like 0767: built here only on a tiny table (tests, dev), by physical size.
-- On a larger one the migration only notes it, and db:migrate:deploy then runs
--   pnpm --filter @botiverse/raft-server db:create-device-session-key-indexes
-- (CREATE INDEX CONCURRENTLY IF NOT EXISTS, then indisvalid/indisready;
-- scripts/device-session-key-indexes.ts) before the post-migration index guard
-- (src/db/postMigrationIndexes.ts). Additive only: until it is built, the
-- lookup runs as before.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
DO $$
BEGIN
  IF pg_relation_size('public.message_mentions'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_message_mentions_channel_notified" ON "message_mentions" USING btree ("channel_id","id") WHERE notified_at IS NOT NULL;
  ELSE
    RAISE NOTICE 'message_mentions is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_message_mentions_channel_notified';
  END IF;
END
$$;
