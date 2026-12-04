-- When a person closed an ended-failed migration's card on the agent profile
-- (POST /api/agents/:id/migration/dismiss). Nullable, no default: adding it
-- rewrites nothing and every existing row stays null (not dismissed).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "agent_migrations" ADD COLUMN "notice_dismissed_at" timestamp with time zone;
