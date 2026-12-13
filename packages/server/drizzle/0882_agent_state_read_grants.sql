-- Agent state-history grants and their read log (#wg-rbac:#142): a server owner
-- or admin lets one agent read another agent's state history (state and time
-- only); every read is logged. Two new, empty tables with all their constraints
-- (no NOT VALID / VALIDATE split: the tables are empty). Only the new routes
-- and deleteAgent write them, and older server code never names them, so
-- rolling back leaves them unused. The foreign keys take SHARE ROW EXCLUSIVE
-- locks on `servers`, `agents` and `users` (hot): give up after 2 s rather
-- than queue reads behind a long transaction.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "agent_state_read_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" uuid NOT NULL,
	"reader_agent_id" uuid NOT NULL,
	"target_agent_id" uuid NOT NULL,
	"granted_by_user_id" uuid,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"ended_by_user_id" uuid,
	CONSTRAINT "agent_state_read_grants_not_self" CHECK ("agent_state_read_grants"."reader_agent_id" <> "agent_state_read_grants"."target_agent_id"),
	CONSTRAINT "agent_state_read_grants_end" CHECK (("agent_state_read_grants"."ended_at" IS NULL AND "agent_state_read_grants"."end_reason" IS NULL AND "agent_state_read_grants"."ended_by_user_id" IS NULL)
    OR ("agent_state_read_grants"."ended_at" IS NOT NULL AND "agent_state_read_grants"."end_reason" IN ('revoked', 'agent_removed')))
);
--> statement-breakpoint
CREATE TABLE "agent_state_reads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"reader_agent_id" uuid NOT NULL,
	"target_agent_id" uuid NOT NULL,
	"window_from" timestamp with time zone NOT NULL,
	"window_to" timestamp with time zone NOT NULL,
	"event_count" integer NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_state_reads_window" CHECK ("agent_state_reads"."window_from" < "agent_state_reads"."window_to"),
	CONSTRAINT "agent_state_reads_event_count" CHECK ("agent_state_reads"."event_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "agent_state_read_grants" ADD CONSTRAINT "agent_state_read_grants_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_state_read_grants" ADD CONSTRAINT "agent_state_read_grants_reader_agent_id_agents_id_fk" FOREIGN KEY ("reader_agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_state_read_grants" ADD CONSTRAINT "agent_state_read_grants_target_agent_id_agents_id_fk" FOREIGN KEY ("target_agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_state_read_grants" ADD CONSTRAINT "agent_state_read_grants_granted_by_user_id_users_id_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_state_read_grants" ADD CONSTRAINT "agent_state_read_grants_ended_by_user_id_users_id_fk" FOREIGN KEY ("ended_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_state_reads" ADD CONSTRAINT "agent_state_reads_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_state_reads" ADD CONSTRAINT "agent_state_reads_reader_agent_id_agents_id_fk" FOREIGN KEY ("reader_agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_state_reads" ADD CONSTRAINT "agent_state_reads_target_agent_id_agents_id_fk" FOREIGN KEY ("target_agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_state_read_grants_live_pair" ON "agent_state_read_grants" USING btree ("reader_agent_id","target_agent_id") WHERE ended_at is null;--> statement-breakpoint
CREATE INDEX "idx_agent_state_read_grants_target" ON "agent_state_read_grants" USING btree ("target_agent_id");--> statement-breakpoint
CREATE INDEX "idx_agent_state_read_grants_server" ON "agent_state_read_grants" USING btree ("server_id","granted_at");--> statement-breakpoint
CREATE INDEX "idx_agent_state_reads_server" ON "agent_state_reads" USING btree ("server_id","read_at");--> statement-breakpoint
CREATE INDEX "idx_agent_state_reads_target" ON "agent_state_reads" USING btree ("target_agent_id","read_at");--> statement-breakpoint
CREATE INDEX "idx_agent_state_reads_reader" ON "agent_state_reads" USING btree ("reader_agent_id");
