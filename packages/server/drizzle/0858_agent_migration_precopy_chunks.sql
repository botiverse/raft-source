-- Two-pass agent migration, pass-1 transfer (#wg-agent-migration:#32 §C8,
-- flag agent_migration_precopy_v0): pass 1's chunk receipts in their own table
-- (same shape as agent_migration_chunk_receipts; its object keys are
-- …/resumable/<gen>/precopy/chunks/<i>), and pass 1's control manifest, upload
-- completion and the target's staged report on the migration row. Every
-- existing row stays null and the new table starts empty: no move uses them
-- until a Computer advertises the precopy capabilities and the flag is on.
--
-- Locks: CREATE TABLE touches no existing table; ADD COLUMN without a default
-- is catalog-only (ACCESS EXCLUSIVE on agent_migrations until commit); the new
-- table's FK takes SHARE ROW EXCLUSIVE on agent_migrations and validates
-- nothing (the table is empty). 2s lock wait, then the deploy retries.
-- Rolling deploy: an older replica never reads or writes any of these, and its
-- moves are single pass.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "agent_migration_precopy_chunk_receipts" (
	"migration_id" uuid NOT NULL,
	"transport_generation" text NOT NULL,
	"lease_id" text NOT NULL,
	"chunk_index" integer NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"source_etag" text,
	"source_receipt_at" timestamp with time zone,
	"target_receipt_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_migration_precopy_chunk_receipts_migration_id_transport_generation_chunk_index_pk" PRIMARY KEY("migration_id","transport_generation","chunk_index")
);
--> statement-breakpoint
ALTER TABLE "agent_migrations" ADD COLUMN "precopy_control_manifest" jsonb;--> statement-breakpoint
ALTER TABLE "agent_migrations" ADD COLUMN "precopy_control_sha256" text;--> statement-breakpoint
ALTER TABLE "agent_migrations" ADD COLUMN "precopy_upload_completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_migrations" ADD COLUMN "precopy_target_staged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_migration_precopy_chunk_receipts" ADD CONSTRAINT "agent_migration_precopy_chunk_receipts_migration_id_agent_migrations_id_fk" FOREIGN KEY ("migration_id") REFERENCES "public"."agent_migrations"("id") ON DELETE cascade ON UPDATE no action;