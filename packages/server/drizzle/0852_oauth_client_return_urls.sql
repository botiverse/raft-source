-- An App's return URLs after the first (#wg-apps-ux:#48; schema.ts
-- oauth_client_return_urls, services/oauthClientReturnUrls.ts): positions 2
-- to 5, for redirecting only (they prove no origin). Position 1 stays
-- oauth_clients.return_url, untouched.
--
-- One new empty table, not in slock_rw_publication (puballtables is false;
-- Tenny 1221a805): its foreign key takes SHARE ROW EXCLUSIVE on oauth_clients
-- for an instant (hot: a 2 s lock wait); nothing else is touched. Rollback and
-- rolling deploy: the previous release never reads or writes the table, and an
-- App edited by it keeps entries 2-5 here unread (its authorize matches the
-- first URL only, as before).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "oauth_client_return_urls" (
	"client_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	"url" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_client_return_urls_client_id_position_pk" PRIMARY KEY("client_id","position"),
	CONSTRAINT "oauth_client_return_urls_position_valid" CHECK ("oauth_client_return_urls"."position" BETWEEN 2 AND 5),
	CONSTRAINT "oauth_client_return_urls_url_valid" CHECK (length("oauth_client_return_urls"."url") BETWEEN 1 AND 2048)
);
--> statement-breakpoint
ALTER TABLE "oauth_client_return_urls" ADD CONSTRAINT "oauth_client_return_urls_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_oauth_client_return_urls_client_url" ON "oauth_client_return_urls" USING btree ("client_id","url");