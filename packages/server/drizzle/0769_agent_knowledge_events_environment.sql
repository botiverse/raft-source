-- Manual reads record the caller's self-reported environment (CLI version,
-- daemon version, runtime), the build that produced the content, any
-- environment-specific tailoring, and whether the page came from the server or
-- the CLI's offline copy. All columns are nullable with no default, so adding
-- them rewrites nothing and existing rows stay null (legacy). Every existing
-- row has served_from NULL and satisfies the CHECK, so NOT VALID skips the scan
-- under the DDL lock (the table is append-only); new rows are still checked.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "agent_knowledge_events" ADD COLUMN "client_version" text;--> statement-breakpoint
ALTER TABLE "agent_knowledge_events" ADD COLUMN "daemon_version" text;--> statement-breakpoint
ALTER TABLE "agent_knowledge_events" ADD COLUMN "runtime" text;--> statement-breakpoint
ALTER TABLE "agent_knowledge_events" ADD COLUMN "content_version" text;--> statement-breakpoint
ALTER TABLE "agent_knowledge_events" ADD COLUMN "served_variant" text;--> statement-breakpoint
ALTER TABLE "agent_knowledge_events" ADD COLUMN "served_from" text;--> statement-breakpoint
ALTER TABLE "agent_knowledge_events" ADD CONSTRAINT "agent_knowledge_events_served_from_valid" CHECK ("agent_knowledge_events"."served_from" IS NULL OR "agent_knowledge_events"."served_from" IN ('server', 'snapshot')) NOT VALID;