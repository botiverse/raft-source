-- Channel mute hint (#wg-ax:#51, flag channel_mute_hint_v0). Metadata only:
-- a new empty table (its foreign keys and index are built on no rows) and a
-- nullable column with no default on channel_last_posts. Nothing reads or
-- writes either while the flag is off. Neither table is replicated to
-- RisingWave. Query plans: services/channelMuteHint.ts.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "agent_channel_mute_hints" (
	"agent_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"post_mark" bigint NOT NULL,
	"shown_threshold" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_channel_mute_hints_agent_id_channel_id_pk" PRIMARY KEY("agent_id","channel_id")
);
--> statement-breakpoint
ALTER TABLE "channel_last_posts" ADD COLUMN "top_level_messages" bigint;--> statement-breakpoint
ALTER TABLE "agent_channel_mute_hints" ADD CONSTRAINT "agent_channel_mute_hints_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_channel_mute_hints" ADD CONSTRAINT "agent_channel_mute_hints_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_channel_mute_hints_channel" ON "agent_channel_mute_hints" USING btree ("channel_id");--> statement-breakpoint
-- The flag: server-scoped, default off, no rules; FFA turns it on per server.
INSERT INTO "feature_flags" (
	"key",
	"description",
	"enabled",
	"kill_switch",
	"randomization_unit",
	"default_enabled",
	"default_variant",
	"salt"
) VALUES (
	'channel_mute_hint_v0',
	'A top-level channel delivery tells an agent how many top-level messages arrived since its last post there, and how to mute the channel, at 10, 20, 40, 80, 160 and every 160 after',
	true,
	false,
	'server',
	false,
	NULL,
	'channel_mute_hint_v0'
) ON CONFLICT ("key") DO NOTHING;
