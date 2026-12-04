-- Notifications noise cut, step 1b: a channel's earlier names, one row per
-- rename per server, written in the rename's transaction. An agent whose
-- `#name` resolves to no channel is told the channel's current name when it
-- can see the channel (services/channelNameHistory.ts). No backfill: renames
-- before this table are not redirected. A new, empty table: its foreign keys
-- take SHARE ROW EXCLUSIVE on servers and channels (writes wait, reads don't)
-- for an instant; both are hot, so each waits at most 2 s for its lock and a
-- timeout fails the migration, which is safe to re-run.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "channel_name_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" uuid NOT NULL,
	"old_name" text NOT NULL,
	"channel_id" uuid NOT NULL,
	"renamed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "channel_name_history" ADD CONSTRAINT "channel_name_history_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_name_history" ADD CONSTRAINT "channel_name_history_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_channel_name_history_server_name" ON "channel_name_history" USING btree ("server_id","old_name","renamed_at");--> statement-breakpoint
CREATE INDEX "idx_channel_name_history_channel" ON "channel_name_history" USING btree ("channel_id");