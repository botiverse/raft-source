-- #proj-apps:#101 (App notification design v8 §2.2, §2.7): an App's agent
-- event carries a title, its Topic's title and state, a relation and a
-- category beside its summary; an App declares its notification categories.
-- Nothing reads them to decide a wake yet. Every new column is nullable or has
-- a constant default, so each ADD COLUMN is a catalog change in PostgreSQL
-- 11+: no table rewrite, no scan. Every app event and inbox read touches
-- third_party_agent_events, so each ALTER waits at most 2 s for its lock
-- instead of queueing them behind a long transaction; a timeout fails the
-- migration, which is safe to re-run. Neither table is a hot table.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN "notification_categories" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "third_party_agent_events" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "third_party_agent_events" ADD COLUMN "title_truncated" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "third_party_agent_events" ADD COLUMN "object_title" text;--> statement-breakpoint
ALTER TABLE "third_party_agent_events" ADD COLUMN "object_title_truncated" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "third_party_agent_events" ADD COLUMN "object_state" text;--> statement-breakpoint
ALTER TABLE "third_party_agent_events" ADD COLUMN "relation" text;--> statement-breakpoint
ALTER TABLE "third_party_agent_events" ADD COLUMN "category" text;