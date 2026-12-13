-- Two-pass agent migration (#wg-agent-migration:#32 §C, flag
-- agent_migration_precopy_v0): when the source copies the workspace while the
-- agent still runs (precopy_deadline_at: offered, set at start), and when that
-- pass began and ended. Every existing row stays null: a single-pass move.
--
-- Locks: ADD COLUMN without a default is catalog-only; it takes ACCESS
-- EXCLUSIVE on agent_migrations until commit. 2s lock wait, then the deploy
-- retries.
-- Rolling deploy: an older replica never reads or writes the columns, and it
-- never offers precopy, so its rows keep them null.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "agent_migrations" ADD COLUMN "precopy_deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_migrations" ADD COLUMN "precopy_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_migrations" ADD COLUMN "precopy_ended_at" timestamp with time zone;
