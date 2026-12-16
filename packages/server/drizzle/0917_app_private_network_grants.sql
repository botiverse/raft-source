-- A server owner or admin lets one of the Server's own Apps reach private
-- addresses at its exact HTTPS origin, inside the address ranges they wrote,
-- for agents on the Server's self-hosted Computers (#proj-apps:#169;
-- services/appPrivateNetworkGrants.ts). One new, empty table; older server
-- code never names it, so rolling the code back leaves it unused.
-- Reverse: DROP TABLE "app_private_network_grants";
-- Locks: the foreign keys take SHARE ROW EXCLUSIVE on oauth_clients and users
-- for the instant (blocks writes, not reads); give up after 2 s rather than
-- queue sign-ups or App edits behind a long transaction. No key to servers
-- (hot): the rows go with the App, which a closed server's purge deletes.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "app_private_network_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"origin" text NOT NULL,
	"address_ranges" text[] NOT NULL,
	"updated_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_private_network_grants_origin_https" CHECK ("app_private_network_grants"."origin" LIKE 'https://%'),
	CONSTRAINT "app_private_network_grants_ranges_count" CHECK (cardinality("app_private_network_grants"."address_ranges") BETWEEN 1 AND 8)
);
--> statement-breakpoint
ALTER TABLE "app_private_network_grants" ADD CONSTRAINT "app_private_network_grants_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_private_network_grants" ADD CONSTRAINT "app_private_network_grants_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_app_private_network_grants_server_client" ON "app_private_network_grants" USING btree ("server_id","client_id");--> statement-breakpoint
CREATE INDEX "idx_app_private_network_grants_client" ON "app_private_network_grants" USING btree ("client_id");