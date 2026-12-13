-- Batch migration confirm card (#wg-agent-migration:#31, contract v2 §7):
-- agent_migrations.batch_id names the batch whose item started the migration
-- (null on every existing row and on every migration not started from a batch).
-- The partial index serves the executor's recovery lookup and the SET NULL when
-- a batch row goes.
--
-- Locks: ADD COLUMN without a default is catalog-only; it and the index take
-- ACCESS EXCLUSIVE / SHARE on agent_migrations (not hot, a few rows per agent),
-- the foreign key SHARE ROW EXCLUSIVE on agent_migration_batches (new), until
-- commit. 2s lock wait, then the deploy retries.
-- Rolling deploy: an older replica never reads or writes the column.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "agent_migrations" ADD COLUMN "batch_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_migrations" ADD CONSTRAINT "agent_migrations_batch_id_agent_migration_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."agent_migration_batches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_migrations_batch" ON "agent_migrations" USING btree ("batch_id") WHERE "agent_migrations"."batch_id" IS NOT NULL;