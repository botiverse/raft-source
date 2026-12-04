-- app_installation_removals (#proj-stamp:#174): one row per App installation
-- that is gone, so the installation lookup, POST /api/oauth/requests/agent and
-- the token exchange can tell the App `installation_removed`
-- (services/appInstallationRemovals.ts). The new, empty table, its key to
-- oauth_clients (hot: a 2 s lock wait) and its index; nothing else. No key to
-- servers on purpose: the row outlives a deleted Server's purge.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "app_installation_removals" (
	"installation_id" uuid PRIMARY KEY NOT NULL,
	"client_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"removed_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	CONSTRAINT "app_installation_removals_reason_valid" CHECK ("app_installation_removals"."reason" IN ('uninstalled', 'server_deleted'))
);
--> statement-breakpoint
ALTER TABLE "app_installation_removals" ADD CONSTRAINT "app_installation_removals_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_app_installation_removals_client_server" ON "app_installation_removals" USING btree ("client_id","server_id","removed_at");
