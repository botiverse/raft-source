-- #proj-apps:#101 (RFC 081 §15.5, §15.9): what the wake rules decided for an
-- event (the rule, a wake that got past the agent's choices or the App's
-- declaration, which the 20-an-hour cap counts, and whether it followed its
-- Topic), and the shadow result step 3 would give, recorded for every event.
-- Nullable or constant defaults: catalog-only ADD COLUMNs, no rewrite, no
-- scan. Every app event and inbox read touches this table, so each ALTER
-- waits at most 2 s for its lock; a timeout fails the migration, which is
-- safe to re-run. Not a hot table.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "third_party_agent_events" ADD COLUMN "wake_rule" text;--> statement-breakpoint
ALTER TABLE "third_party_agent_events" ADD COLUMN "wake_pierced" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "third_party_agent_events" ADD COLUMN "wake_follow" text;--> statement-breakpoint
ALTER TABLE "third_party_agent_events" ADD COLUMN "shadow_wake_outcome" text;--> statement-breakpoint
ALTER TABLE "third_party_agent_events" ADD COLUMN "shadow_wake_rule" text;