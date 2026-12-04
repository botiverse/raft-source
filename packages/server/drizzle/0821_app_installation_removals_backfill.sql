-- Installations on a Server deleted before app_installation_removals existed
-- (#proj-stamp:#174): the Server's deletion now writes their rows, reason
-- `server_deleted`, at the time it was deleted; these get the same, so the
-- lookup answers `installation_removed` for them too. One INSERT; it reads
-- only installations whose Server is deleted (the closed-server purge removes
-- them 30 days later, so few). No event for them: the deletion happened
-- before Apps could be told.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
INSERT INTO "app_installation_removals" ("installation_id", "client_id", "server_id", "removed_at", "reason")
SELECT i."id", i."client_id", i."server_id", s."deleted_at", 'server_deleted'
  FROM "oauth_client_installs" i
  JOIN "servers" s ON s."id" = i."server_id"
 WHERE s."deleted_at" IS NOT NULL
ON CONFLICT DO NOTHING;
