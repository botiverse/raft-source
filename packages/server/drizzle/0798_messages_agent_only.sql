-- Notifications noise cut, step 1d: whether a message is an agents-only system
-- message (SYSTEM_MESSAGE_AUDIENCE `agents`, systemMessageBornReadRegistry).
-- Written once at insert from the registry (systemMessageAgentOnly), never
-- updated; for the RisingWave views later. A display rule, not a permission or
-- secrecy mechanism: Postgres reads still filter by system_subtype. A constant
-- default, so the ADD COLUMN is a catalog change in PostgreSQL 11+: no table
-- rewrite, no scan. No backfill, by decision: older channel.self_unfollow_thread
-- rows read false and can still surface as a thread's latest-reply preview until
-- the next reply (accepted; an UPDATE on unindexed system_subtype would scan
-- messages). messages is a hot table, so the ALTER waits at
-- most 2 s for its lock; a timeout fails the migration, which is safe to re-run.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "agent_only" boolean DEFAULT false NOT NULL;
