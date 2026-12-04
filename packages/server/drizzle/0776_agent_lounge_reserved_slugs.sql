-- Agent Lounge names, step 1 (#proj-chat:#15, Tenny e5624dd5): every lounge
-- moves to the reserved slug `_lounge-<agent>-<id4>` (shared agentLoungeSlug),
-- which no person's channel can take (names start with a letter; the server
-- also refuses the prefix). That frees `<agent>-lounge` for people. The old
-- name keeps resolving to the lounge and stays untakeable
-- (agent_lounge_legacy_names) until step 2 drops it, so an agent or old
-- daemon replying to it still reaches the lounge, never another channel.
--
-- Production 11-23 04:13Z (read replica): 40 lounges on 5 servers, every name
-- exactly `<base>-lounge`, longest 23. The rename touches those 40 rows.
-- Lock budget: the new table is empty; its FKs take SHARE ROW EXCLUSIVE on
-- servers and agent_lounges for a moment.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "agent_lounge_legacy_names" (
	"server_id" uuid NOT NULL,
	"name" text NOT NULL,
	"channel_id" uuid NOT NULL,
	CONSTRAINT "agent_lounge_legacy_names_server_id_name_pk" PRIMARY KEY("server_id","name")
);
--> statement-breakpoint
ALTER TABLE "agent_lounge_legacy_names" ADD CONSTRAINT "agent_lounge_legacy_names_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_lounge_legacy_names" ADD CONSTRAINT "agent_lounge_legacy_names_channel_id_agent_lounges_channel_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."agent_lounges"("channel_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
INSERT INTO "agent_lounge_legacy_names" ("server_id", "name", "channel_id")
SELECT c."server_id", c."name", c."id"
FROM "agent_lounges" l
JOIN "channels" c ON c."id" = l."channel_id"
WHERE c."deleted_at" IS NULL AND c."name" NOT LIKE '\_lounge-%'
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- Base = the old name without `-lounge` (already lower-cased and cleaned when
-- the lounge was created), cut to 19 characters so the slug fits 32, edges
-- trimmed: the same rule as agentLoungeSlug. A lounge whose agent is gone
-- takes its id characters from the channel id.
UPDATE "channels" c
SET "name" = '_lounge-'
	|| coalesce(nullif(regexp_replace(left(regexp_replace(c."name", '-lounge(-[0-9]+)?$', ''), 19), '^[-_]+|[-_]+$', '', 'g'), ''), 'agent')
	|| '-' || left(replace(coalesce(l."agent_id", c."id")::text, '-', ''), 4)
FROM "agent_lounges" l
WHERE l."channel_id" = c."id" AND c."name" NOT LIKE '\_lounge-%';
