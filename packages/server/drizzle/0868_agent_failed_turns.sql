-- Failed Turn Notice & Retry (#proj-runtime:#139, design artifact v5):
-- New empty table `agent_failed_turns` + indexes (100% expand-only, no backfill,
-- no existing table altered). Foreign keys take SHARE ROW EXCLUSIVE on agents
-- and servers briefly; lock_timeout bounds lock wait.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "agent_failed_turns" (
	"agent_id" uuid NOT NULL,
	"turn_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"failure_class" text NOT NULL,
	"resets_at" timestamp with time zone,
	"has_partial_output" boolean DEFAULT false NOT NULL,
	"raw_detail" text,
	"targets" jsonb NOT NULL,
	"state" text DEFAULT 'failed' NOT NULL,
	"blocker_cleared_at" timestamp with time zone,
	"retry_dispatched_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_failed_turns_agent_id_turn_id_pk" PRIMARY KEY("agent_id","turn_id"),
	CONSTRAINT "agent_failed_turns_state_check" CHECK ("agent_failed_turns"."state" IN ('failed', 'retrying')),
	CONSTRAINT "agent_failed_turns_failure_class_check" CHECK ("agent_failed_turns"."failure_class" IN ('ProviderConnectionError', 'ProviderStreamError', 'ProviderServerError', 'TimeoutError', 'RateLimitError', 'quota_exhausted', 'AuthError', 'BillingError', 'ModelConfigError', 'InputTooLargeError', 'MessageTooLargeError', 'RuntimeError'))
);
--> statement-breakpoint
ALTER TABLE "agent_failed_turns" ADD CONSTRAINT "agent_failed_turns_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_failed_turns" ADD CONSTRAINT "agent_failed_turns_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_failed_turns_created_at" ON "agent_failed_turns" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_agent_failed_turns_server_created" ON "agent_failed_turns" USING btree ("server_id","created_at");