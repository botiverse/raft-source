-- Unmute catch-up skip windows (#wg-ax:#59): new empty PG-only table (not
-- replicated to RisingWave). Foreign keys take SHARE ROW EXCLUSIVE on agents
-- and channels briefly; nothing else is touched.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "agent_channel_unmute_windows" (
	"agent_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"muted_from_seq" bigint NOT NULL,
	"muted_through_seq" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_channel_unmute_windows_agent_id_channel_id_muted_from_seq_pk" PRIMARY KEY("agent_id","channel_id","muted_from_seq"),
	CONSTRAINT "agent_channel_unmute_windows_seq_order" CHECK ("agent_channel_unmute_windows"."muted_through_seq" >= "agent_channel_unmute_windows"."muted_from_seq")
);
--> statement-breakpoint
ALTER TABLE "agent_channel_unmute_windows" ADD CONSTRAINT "agent_channel_unmute_windows_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_channel_unmute_windows" ADD CONSTRAINT "agent_channel_unmute_windows_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_channel_unmute_windows_channel" ON "agent_channel_unmute_windows" USING btree ("channel_id");