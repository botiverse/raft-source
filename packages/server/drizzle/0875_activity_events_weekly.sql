SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "agent_activity_events_weekly" (
	"id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"activity" text NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"entries" json NOT NULL,
	"dedupe_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_activity_events_weekly_id_created_at_pk" PRIMARY KEY("id","created_at")
) PARTITION BY RANGE ("created_at");
--> statement-breakpoint
CREATE INDEX "idx_aae_weekly_agent_created" ON "agent_activity_events_weekly" USING btree ("agent_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_aae_weekly_agent_dedupe" ON "agent_activity_events_weekly" USING btree ("agent_id","dedupe_key") WHERE "agent_activity_events_weekly"."dedupe_key" IS NOT NULL;
--> statement-breakpoint
DO $initial$
DECLARE
  monday date := date_trunc('week', now() AT TIME ZONE 'UTC')::date;
  start_day date;
BEGIN
  FOR offset_weeks IN -5..4 LOOP
    start_day := monday + offset_weeks * 7;
    EXECUTE format('CREATE TABLE public.%I PARTITION OF public.agent_activity_events_weekly FOR VALUES FROM (%L) TO (%L)',
      'aae_week_' || to_char(start_day, 'IYYY_"w"IW'), start_day || ' 00:00:00+00', (start_day + 7) || ' 00:00:00+00');
  END LOOP;
END
$initial$;
