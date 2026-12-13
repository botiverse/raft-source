-- Fills oauth_client_install_sources (previous migration) from the audit log:
-- for each installation there now on another Server than its App's own, the
-- `private_share.installed` event written in the transaction that made it
-- (the install and the event share the transaction's now(), so their
-- created_at are equal), when the share link it names still exists. Any other
-- event belongs to another installation; a Marketplace install has
-- `marketplace.installed` and stays out, so its maker can never remove it from
-- the App's side. `installed_at` is the installation's own created_at.
--
-- Data only: one INSERT into the new, still empty table. It reads
-- oauth_client_installs (a few thousand rows), integration_audit_events through
-- idx_integration_audit_client_time (by App and time, one App's events) and
-- oauth_client_share_links by its text id (a small table): ACCESS SHARE only,
-- which waits for nothing but an ACCESS EXCLUSIVE. The foreign keys were added
-- in their own file so no lock on a hot table is held while this runs.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
INSERT INTO "oauth_client_install_sources" ("client_id", "server_id", "share_link_id", "installed_at")
SELECT DISTINCT ON (i."client_id", i."server_id") i."client_id", i."server_id", l."id", i."created_at"
  FROM "oauth_client_installs" i
  JOIN "oauth_clients" c ON c."id" = i."client_id" AND c."server_id" <> i."server_id"
  JOIN "integration_audit_events" e
    ON e."client_id" = i."client_id"
   AND e."created_at" = i."created_at"
   AND e."server_id" = i."server_id"
   AND e."event_type" = 'private_share.installed'
   AND e."outcome" = 'success'
  JOIN "oauth_client_share_links" l
    ON l."id"::text = e."metadata"->>'shareLinkId'
   AND l."client_id" = i."client_id"
 ORDER BY i."client_id", i."server_id", e."created_at" ASC
ON CONFLICT DO NOTHING;
