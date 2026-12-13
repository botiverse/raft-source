CREATE TABLE "activity_erased_agents" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"server_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "activity_erased_servers" (
	"server_id" uuid PRIMARY KEY NOT NULL,
	"purged_at" timestamp with time zone NOT NULL,
	"verified_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "idx_activity_erased_agents_server" ON "activity_erased_agents" USING btree ("server_id");--> statement-breakpoint
CREATE INDEX "idx_activity_erasure_pending" ON "activity_erased_servers" USING btree ("purged_at") WHERE "activity_erased_servers"."verified_at" IS NULL;