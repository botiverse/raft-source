-- Which share link an installation came through (#wg-apps-ux:#48, Tenny
-- bb40584a; schema.ts oauth_client_install_sources). Filled from the audit
-- log by the next migration (oauth_client_install_sources_backfill), then
-- written with each share-link install and deleted with each uninstall.
--
-- A new, empty table, not in slock_rw_publication (puballtables is false;
-- Tenny 1221a805). Its foreign keys take SHARE ROW EXCLUSIVE on oauth_clients
-- (hot) and oauth_client_share_links until this file commits, so it touches
-- only the new table and gives up after 2 s (the deploy retries). Rolling
-- deploy and rollback: an older replica never reads or writes it; a share-link
-- install it makes has no row here, so its maker can't remove it from the
-- App's side until the next backfill (the same audit event is there).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "oauth_client_install_sources" (
	"client_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"share_link_id" uuid NOT NULL,
	"installed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "oauth_client_install_sources_client_id_server_id_pk" PRIMARY KEY("client_id","server_id")
);
--> statement-breakpoint
ALTER TABLE "oauth_client_install_sources" ADD CONSTRAINT "oauth_client_install_sources_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_client_install_sources" ADD CONSTRAINT "oauth_client_install_sources_share_link_id_oauth_client_share_links_id_fk" FOREIGN KEY ("share_link_id") REFERENCES "public"."oauth_client_share_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_oauth_client_install_sources_share_link" ON "oauth_client_install_sources" USING btree ("share_link_id");