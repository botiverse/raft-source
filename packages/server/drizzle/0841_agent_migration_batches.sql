-- Batch migration confirm card (#wg-agent-migration:#31, contract v2 §7): an
-- agent prepares up to 10 moves to other Computers on one card, a person
-- confirms them once, a server-side executor runs them one after another.
--   agent_migration_batches      one row per card: the frozen manifest and its
--                                sha256, who prepared (agent) and confirmed
--                                (person), state, expiry, the executor lease.
--                                The audit record of the batch.
--   agent_migration_batch_items  one row per move, in run order (idx), with the
--                                migration the executor started for it.
-- agent_migrations.batch_id comes in the next migration (one table per file
-- that takes ACCESS EXCLUSIVE; this one only creates tables).
--
-- Locks: both tables are new and empty. The foreign keys to servers, agents and
-- users (hot) and agent_migrations take SHARE ROW EXCLUSIVE on them (writes
-- wait, reads do not) until commit: 2s lock wait, then the deploy retries.
-- Rolling deploy: no older replica reads or writes these tables.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "agent_migration_batch_items" (
	"batch_id" uuid NOT NULL,
	"idx" smallint NOT NULL,
	"agent_id" uuid NOT NULL,
	"source_machine_id" uuid NOT NULL,
	"target_machine_id" uuid NOT NULL,
	"state" text NOT NULL,
	"migration_id" uuid,
	"failure_code" text,
	"failure_message" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "agent_migration_batch_items_batch_id_idx_pk" PRIMARY KEY("batch_id","idx"),
	CONSTRAINT "agent_migration_batch_items_migration_id_unique" UNIQUE("migration_id"),
	CONSTRAINT "agent_migration_batch_items_idx_range" CHECK ("agent_migration_batch_items"."idx" >= 0 AND "agent_migration_batch_items"."idx" < 10),
	CONSTRAINT "agent_migration_batch_items_state_check" CHECK ("agent_migration_batch_items"."state" IN ('pending', 'running', 'succeeded', 'failed', 'skipped')),
	CONSTRAINT "agent_migration_batch_items_distinct_machines" CHECK ("agent_migration_batch_items"."source_machine_id" <> "agent_migration_batch_items"."target_machine_id")
);
--> statement-breakpoint
CREATE TABLE "agent_migration_batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" uuid NOT NULL,
	"card_message_id" uuid NOT NULL,
	"report_channel_id" uuid NOT NULL,
	"prepared_by_agent_id" uuid,
	"confirmed_by_user_id" uuid,
	"confirmed_at" timestamp with time zone,
	"manifest" jsonb NOT NULL,
	"manifest_sha256" text NOT NULL,
	"state" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"stopped_by_user_id" uuid,
	"lease_id" text,
	"lease_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_migration_batches_state_check" CHECK ("agent_migration_batches"."state" IN ('pending', 'running', 'completed', 'stopped_on_failure', 'expired', 'cancelled')),
	CONSTRAINT "agent_migration_batches_manifest_sha256_check" CHECK ("agent_migration_batches"."manifest_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "agent_migration_batches_confirmed_shape" CHECK (("agent_migration_batches"."state" IN ('pending', 'expired') AND "agent_migration_batches"."confirmed_at" IS NULL) OR ("agent_migration_batches"."state" IN ('running', 'completed', 'stopped_on_failure') AND "agent_migration_batches"."confirmed_at" IS NOT NULL) OR "agent_migration_batches"."state" = 'cancelled'),
	CONSTRAINT "agent_migration_batches_lease_shape" CHECK (("agent_migration_batches"."lease_id" IS NULL) = ("agent_migration_batches"."lease_expires_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "agent_migration_batch_items" ADD CONSTRAINT "agent_migration_batch_items_batch_id_agent_migration_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."agent_migration_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_migration_batch_items" ADD CONSTRAINT "agent_migration_batch_items_migration_id_agent_migrations_id_fk" FOREIGN KEY ("migration_id") REFERENCES "public"."agent_migrations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_migration_batches" ADD CONSTRAINT "agent_migration_batches_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_migration_batches" ADD CONSTRAINT "agent_migration_batches_prepared_by_agent_id_agents_id_fk" FOREIGN KEY ("prepared_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_migration_batches" ADD CONSTRAINT "agent_migration_batches_confirmed_by_user_id_users_id_fk" FOREIGN KEY ("confirmed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_migration_batches" ADD CONSTRAINT "agent_migration_batches_stopped_by_user_id_users_id_fk" FOREIGN KEY ("stopped_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_migration_batch_items_active_agent" ON "agent_migration_batch_items" USING btree ("agent_id") WHERE "agent_migration_batch_items"."state" IN ('pending', 'running');--> statement-breakpoint
CREATE INDEX "idx_agent_migration_batches_server" ON "agent_migration_batches" USING btree ("server_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_agent_migration_batches_card_message" ON "agent_migration_batches" USING btree ("card_message_id");--> statement-breakpoint
CREATE INDEX "idx_agent_migration_batches_running_lease" ON "agent_migration_batches" USING btree ("lease_expires_at") WHERE "agent_migration_batches"."state" = 'running';--> statement-breakpoint
CREATE INDEX "idx_agent_migration_batches_pending_expiry" ON "agent_migration_batches" USING btree ("expires_at") WHERE "agent_migration_batches"."state" = 'pending';