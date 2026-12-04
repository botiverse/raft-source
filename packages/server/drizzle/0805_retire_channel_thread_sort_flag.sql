-- Retire forum-style channels (channel_thread_sort_v0, seeded by
-- channel_thread_sort), the last step: delete the flag. Product removed the
-- option (#raft-feature-flag:#14); since #15538 neither the server nor the web
-- registers, reads or evaluates the flag. Deleting its row (its rules cascade)
-- and bumping the global config version, as other retirements do
-- (retire_agent_call_flag). Running it again changes nothing.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
WITH "removed" AS (
  DELETE FROM "feature_flags" WHERE "key" = 'channel_thread_sort_v0' RETURNING "key"
)
INSERT INTO "feature_flag_config_versions" ("scope", "version", "updated_at", "updated_by", "last_audit_event_id")
SELECT 'global', 1, now(), 'migration:retire-channel-thread-sort', NULL FROM "removed"
ON CONFLICT ("scope") DO UPDATE SET
  "version" = "feature_flag_config_versions"."version" + 1,
  "updated_at" = now(),
  "updated_by" = 'migration:retire-channel-thread-sort',
  "last_audit_event_id" = NULL;
