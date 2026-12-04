-- Raft Code (docs/contracts/raft-code.md): the server's row per coding session,
-- what each person has looked at, and handoff progress. Three new, empty
-- tables: their foreign keys take SHARE ROW EXCLUSIVE on servers, users and
-- daemons (writes wait, reads don't) for an instant; nothing else is touched.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "code_handoffs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"session_id" uuid,
	"state" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "code_session_seen" (
	"session_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"turn_id" text NOT NULL,
	CONSTRAINT "code_session_seen_session_id_user_id_pk" PRIMARY KEY("session_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "code_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" uuid NOT NULL,
	"machine_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"private" boolean NOT NULL,
	"title" text NOT NULL,
	"summary" jsonb NOT NULL,
	"status" text NOT NULL,
	"seq" bigint NOT NULL,
	"halted_at" timestamp with time zone,
	"starts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "code_handoffs" ADD CONSTRAINT "code_handoffs_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_handoffs" ADD CONSTRAINT "code_handoffs_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_handoffs" ADD CONSTRAINT "code_handoffs_session_id_code_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."code_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_session_seen" ADD CONSTRAINT "code_session_seen_session_id_code_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."code_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_session_seen" ADD CONSTRAINT "code_session_seen_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_sessions" ADD CONSTRAINT "code_sessions_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_sessions" ADD CONSTRAINT "code_sessions_machine_id_daemons_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."daemons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_sessions" ADD CONSTRAINT "code_sessions_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_code_handoffs_server" ON "code_handoffs" USING btree ("server_id");--> statement-breakpoint
CREATE INDEX "idx_code_handoffs_owner" ON "code_handoffs" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "idx_code_handoffs_session" ON "code_handoffs" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "idx_code_session_seen_user" ON "code_session_seen" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_code_sessions_server_updated" ON "code_sessions" USING btree ("server_id","updated_at");--> statement-breakpoint
CREATE INDEX "idx_code_sessions_machine" ON "code_sessions" USING btree ("machine_id");--> statement-breakpoint
CREATE INDEX "idx_code_sessions_owner" ON "code_sessions" USING btree ("owner_id");