-- External agents made from an agent:create_external card (#raft-architecture:#64):
-- who proposed, confirmed and runs each one, and the one-time handoff of its
-- login to the proposing agent (externalAgentCardService.ts). One new, empty
-- table with all its constraints (no NOT VALID / VALIDATE split: it is empty),
-- and one nullable column on agent_credentials with no default and no foreign
-- key (metadata only, no rewrite, no scan), naming the agent a key was handed to.
-- Only the new routes write them, behind agent_create_external_card_v0 (off);
-- older server code never names them, so rolling back leaves them unused.
-- Reverse: DROP TABLE "external_agent_card_origins";
--          ALTER TABLE "agent_credentials" DROP COLUMN "delivered_to_agent_id";
-- The foreign keys take SHARE ROW EXCLUSIVE locks on `servers`, `agents`,
-- `users`, `session_families` and `agent_credentials` (hot), and the column
-- an ACCESS EXCLUSIVE lock on `agent_credentials` for an instant: give up
-- after 2 s rather than queue reads behind a long transaction.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "external_agent_card_origins" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"server_id" uuid NOT NULL,
	"card_message_id" uuid NOT NULL,
	"proposed_by_agent_id" uuid,
	"confirmed_by_user_id" uuid,
	"confirmed_by_web_session_family_id" uuid,
	"run_by_agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"login_expires_at" timestamp with time zone,
	"login_claimed_at" timestamp with time zone,
	"login_credential_id" uuid,
	"login_cancelled_at" timestamp with time zone,
	"login_cancelled_by_user_id" uuid,
	CONSTRAINT "external_agent_card_origins_handoff_shape" CHECK (NOT ("external_agent_card_origins"."login_claimed_at" IS NOT NULL AND "external_agent_card_origins"."login_cancelled_at" IS NOT NULL)
    AND ("external_agent_card_origins"."login_claimed_at" IS NULL OR "external_agent_card_origins"."login_expires_at" IS NOT NULL)
    AND ("external_agent_card_origins"."login_cancelled_at" IS NULL OR "external_agent_card_origins"."login_expires_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "external_agent_card_origins" ADD CONSTRAINT "external_agent_card_origins_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agent_card_origins" ADD CONSTRAINT "external_agent_card_origins_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agent_card_origins" ADD CONSTRAINT "external_agent_card_origins_proposed_by_agent_id_agents_id_fk" FOREIGN KEY ("proposed_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agent_card_origins" ADD CONSTRAINT "external_agent_card_origins_confirmed_by_user_id_users_id_fk" FOREIGN KEY ("confirmed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agent_card_origins" ADD CONSTRAINT "external_agent_card_origins_confirmed_by_web_session_family_id_session_families_id_fk" FOREIGN KEY ("confirmed_by_web_session_family_id") REFERENCES "public"."session_families"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agent_card_origins" ADD CONSTRAINT "external_agent_card_origins_run_by_agent_id_agents_id_fk" FOREIGN KEY ("run_by_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agent_card_origins" ADD CONSTRAINT "external_agent_card_origins_login_credential_id_agent_credentials_id_fk" FOREIGN KEY ("login_credential_id") REFERENCES "public"."agent_credentials"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_agent_card_origins" ADD CONSTRAINT "external_agent_card_origins_login_cancelled_by_user_id_users_id_fk" FOREIGN KEY ("login_cancelled_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_external_agent_card_origins_card" ON "external_agent_card_origins" USING btree ("card_message_id");--> statement-breakpoint
CREATE INDEX "idx_external_agent_card_origins_proposed_by" ON "external_agent_card_origins" USING btree ("proposed_by_agent_id") WHERE proposed_by_agent_id is not null;--> statement-breakpoint
CREATE INDEX "idx_external_agent_card_origins_run_by" ON "external_agent_card_origins" USING btree ("run_by_agent_id") WHERE run_by_agent_id is not null;--> statement-breakpoint
CREATE INDEX "idx_external_agent_card_origins_login_credential" ON "external_agent_card_origins" USING btree ("login_credential_id") WHERE login_credential_id is not null;--> statement-breakpoint
-- Last, so its ACCESS EXCLUSIVE lock on `agent_credentials` is held only until the commit, not across the foreign keys' lock waits above.
ALTER TABLE "agent_credentials" ADD COLUMN "delivered_to_agent_id" uuid;