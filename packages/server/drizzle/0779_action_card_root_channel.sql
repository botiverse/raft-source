-- The conversion freeze's lookup on indexes (#wg-rbac:#100). When a channel's
-- conversion starts, actionCardScopeRows finds the open action cards to freeze
-- inside the transaction that locks the channel. It filtered only on
-- state = 'prepared', so it read every open card on every server and fetched
-- each one's message: 7.8 s cold on the production replica for a channel with
-- no cards (7,085 open cards), while the channel refused writes.
--
-- action_cards.root_channel_id is a hint, written when a card is posted: the
-- channel whose conversion would carry it. NULL means "not known" and is read
-- by the lookup's full conditions, so it is safe at any time; the lookup keeps
-- its exact conditions and uses these indexes only to find candidates:
--   - idx_action_cards_prepared_root_channel: a channel's open cards;
--   - idx_action_cards_prepared_unknown_root: open cards whose root is NULL
--     (posted by an older server, during a conversion, or cleared by one);
--   - idx_messages_action_named_channel: card messages naming a channel
--     (channel:add_member), on the expression the lookup tests.
-- The column is added here (nullable, no default: catalog only). Existing open
-- cards keep NULL until db:backfill-action-card-root-channels fills them in
-- bounded batches; until then the lookup reads them as it does today.
--
-- Like 0772/0777: the indexes are built here only on tiny tables (tests, dev),
-- by physical size. On larger ones the migration only notes it, and
-- db:migrate:deploy then runs
--   pnpm --filter @botiverse/raft-server db:create-device-session-key-indexes
-- (CREATE INDEX CONCURRENTLY IF NOT EXISTS, then indisvalid/indisready;
-- scripts/device-session-key-indexes.ts) before the post-migration index guard
-- (src/db/postMigrationIndexes.ts). messages is 25 GB on production: its
-- index holds few rows but its build reads the whole table.
-- A root survives no conversion, whatever server image starts it: the trigger
-- below clears, in the transaction that writes an active job row (a start, a
-- retry, the canonical channel set), the roots of the job's source and
-- canonical channels, before that transaction freezes or moves anything. A
-- server on an older image (during a deploy, after an image rollback) writes
-- the same job rows, so its conversions clear too; card writers refuse to
-- write a root while such a job is active (actionCardRootForInsertSql).
-- An UPDATE fires it only when the status, epoch or canonical channel actually
-- changes: while a job stays active no writer stores a root of its channels,
-- so a progress write that repeats the same status has nothing to clear.
-- Until the concurrent build makes idx_action_cards_prepared_root_channel, the
-- trigger's UPDATE scans action_cards (~30 MB on production) once per such
-- change: a few times per conversion. Created under the same 2 s lock_timeout.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
ALTER TABLE "action_cards" ADD COLUMN IF NOT EXISTS "root_channel_id" uuid;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "action_cards_clear_roots_on_conversion"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE "action_cards"
     SET "root_channel_id" = NULL
   WHERE "state" = 'prepared'
     AND "root_channel_id" IN (NEW."source_channel_id", NEW."canonical_channel_id");
  RETURN NULL;
END;
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "action_cards_clear_roots_on_conversion" ON "channel_conversion_jobs";--> statement-breakpoint
CREATE TRIGGER "action_cards_clear_roots_on_conversion"
AFTER INSERT ON "channel_conversion_jobs"
FOR EACH ROW
WHEN (NEW."status" IN ('pending', 'running', 'failed'))
EXECUTE FUNCTION "action_cards_clear_roots_on_conversion"();--> statement-breakpoint
DROP TRIGGER IF EXISTS "action_cards_clear_roots_on_conversion_change" ON "channel_conversion_jobs";--> statement-breakpoint
CREATE TRIGGER "action_cards_clear_roots_on_conversion_change"
AFTER UPDATE OF "status", "conversion_epoch", "canonical_channel_id" ON "channel_conversion_jobs"
FOR EACH ROW
WHEN (NEW."status" IN ('pending', 'running', 'failed')
  AND (OLD."status" IS DISTINCT FROM NEW."status"
    OR OLD."conversion_epoch" IS DISTINCT FROM NEW."conversion_epoch"
    OR OLD."canonical_channel_id" IS DISTINCT FROM NEW."canonical_channel_id"))
EXECUTE FUNCTION "action_cards_clear_roots_on_conversion"();--> statement-breakpoint
DO $$
BEGIN
  IF pg_relation_size('public.action_cards'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_action_cards_prepared_root_channel" ON "action_cards" USING btree ("root_channel_id") WHERE state = 'prepared';
    CREATE INDEX IF NOT EXISTS "idx_action_cards_prepared_unknown_root" ON "action_cards" USING btree ("id") WHERE state = 'prepared' AND root_channel_id IS NULL;
  ELSE
    RAISE NOTICE 'action_cards is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_action_cards_prepared_root_channel and idx_action_cards_prepared_unknown_root';
  END IF;
  IF pg_relation_size('public.messages'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_messages_action_named_channel" ON "messages" USING btree (((action_metadata -> 'action') ->> 'channel')) WHERE ((action_metadata -> 'action') ->> 'channel') IS NOT NULL;
  ELSE
    RAISE NOTICE 'messages is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_messages_action_named_channel';
  END IF;
END
$$;
