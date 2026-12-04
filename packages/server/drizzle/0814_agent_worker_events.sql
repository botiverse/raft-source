-- Worker v1 observability (docs/contracts/worker-events.md): a Worker's
-- timeline, one row per event a daemon sent (agent:worker:events). One new,
-- empty table: its foreign key takes SHARE ROW EXCLUSIVE on agents (writes
-- wait, reads don't) for an instant; nothing else is touched. Not in the
-- RisingWave publication (its table list is explicit). Kept 7 days (hourly
-- prune by created_at).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "agent_worker_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agent_worker_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"server_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"launch_id" text NOT NULL,
	"worker" text NOT NULL,
	"seq" integer NOT NULL,
	"channel_id" uuid,
	"parent_message_id" uuid,
	"task_id" uuid,
	"kind" text NOT NULL,
	"data" jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_worker_events_agent_launch_seq" UNIQUE("agent_id","launch_id","seq")
);
--> statement-breakpoint
ALTER TABLE "agent_worker_events" ADD CONSTRAINT "agent_worker_events_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_worker_events_agent_created" ON "agent_worker_events" USING btree ("agent_id","created_at" DESC);--> statement-breakpoint
CREATE INDEX "idx_agent_worker_events_created" ON "agent_worker_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_agent_worker_events_channel" ON "agent_worker_events" USING btree ("channel_id") WHERE "agent_worker_events"."channel_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_agent_worker_events_agent_bounds" ON "agent_worker_events" USING btree ("agent_id","created_at" DESC) WHERE "agent_worker_events"."kind" IN ('handed_out', 'ended');