-- #proj-apps:#130: people an App knows through a successful card execute
-- (services/appCardExecutors.ts; schema.ts app_card_executors). A new table,
-- empty at deploy: nothing is backfilled, so a person who executed an App's
-- card before this release is known from their next successful execute on.
--
-- One new empty table: its foreign keys take SHARE ROW EXCLUSIVE on
-- oauth_client_installs and oauth_clients for an instant; nothing else is
-- touched. Rollback and rolling deploy: the previous release never reads or
-- writes the table.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "app_card_executors" (
	"installation_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"first_executed_at" timestamp with time zone NOT NULL,
	"last_executed_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "app_card_executors_installation_id_user_id_pk" PRIMARY KEY("installation_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "app_card_executors" ADD CONSTRAINT "app_card_executors_installation_id_oauth_client_installs_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."oauth_client_installs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_card_executors" ADD CONSTRAINT "app_card_executors_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_app_card_executors_server_user" ON "app_card_executors" USING btree ("server_id","user_id");--> statement-breakpoint
CREATE INDEX "idx_app_card_executors_client" ON "app_card_executors" USING btree ("client_id");
