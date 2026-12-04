-- Retire three fully shipped flags (#raft-feature-flag:#16): deep_links_v1
-- (seeded by deep_links_flag), web_preview_v0 (web_preview_flag) and
-- desktop_web_preview_view_v0 (desktop_web_preview_view_flag). All three were
-- on for every server in production with no deny rules; since #15984 and
-- #16494 neither the web nor the desktop app reads them, the server never
-- registered them, and no mobile release reads them. Deleting their rows (their
-- rules cascade) and bumping the global config version once, as other
-- retirements do (retire_channel_thread_sort_flag). Running it again changes
-- nothing.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
WITH "removed" AS (
  DELETE FROM "feature_flags"
  WHERE "key" IN ('deep_links_v1', 'web_preview_v0', 'desktop_web_preview_view_v0')
  RETURNING "key"
)
INSERT INTO "feature_flag_config_versions" ("scope", "version", "updated_at", "updated_by", "last_audit_event_id")
SELECT 'global', 1, now(), 'migration:retire-deep-links-and-web-preview', NULL
WHERE EXISTS (SELECT 1 FROM "removed")
ON CONFLICT ("scope") DO UPDATE SET
  "version" = "feature_flag_config_versions"."version" + 1,
  "updated_at" = now(),
  "updated_by" = 'migration:retire-deep-links-and-web-preview',
  "last_audit_event_id" = NULL;
