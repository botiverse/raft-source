-- Notifications noise cut, step 1a: whether a message can count as unread
-- activity for receivers it does not personally address. False for a `skip`
-- system notice and, where system_messages_history_only is on, for a
-- `history-only` one (systemMessageBornReadRegistry). A constant default, so
-- the ADD COLUMN is a catalog change in PostgreSQL 11+: no table rewrite, no
-- scan; existing rows read true until a later backfill. messages is a hot
-- table, so the ALTER waits at most 2 s for its lock; a timeout fails the
-- migration, which is safe to re-run.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "counts_unread" boolean DEFAULT true NOT NULL;
