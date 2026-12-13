-- The closed-server purge's `count` reads on the read replica as
-- raft_server_search_ro (services/closedServerPurge.ts), and that includes
-- Artifacts' own count (apps/artifacts/purge.ts purgeArtifactsOfServer, mode
-- `count`). The role has no privilege on app_artifacts.
-- Grant exactly the columns those count statements read, no content column
-- (Tenny, #proj-raft-computer:#55 7480c237). Nothing where the role doesn't
-- exist (dev, tests, a fresh database).
-- schema-snapshot: unchanged (role grants only)
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
DO $grant$
BEGIN
  IF to_regrole('raft_server_search_ro') IS NOT NULL THEN
    GRANT USAGE ON SCHEMA app_artifacts TO raft_server_search_ro;
    GRANT SELECT (id, server_id, home_kind, home_channel_id) ON app_artifacts.items TO raft_server_search_ro;
    GRANT SELECT (item_id) ON app_artifacts.versions TO raft_server_search_ro;
    GRANT SELECT (item_id) ON app_artifacts.comments TO raft_server_search_ro;
    GRANT SELECT (server_id, size_bytes) ON app_artifacts.blobs TO raft_server_search_ro;
    -- A GRANT by a role that doesn't own the tables only warns: fail instead.
    IF NOT (has_schema_privilege('raft_server_search_ro', 'app_artifacts', 'USAGE')
      AND has_column_privilege('raft_server_search_ro', 'app_artifacts.items', 'home_channel_id', 'SELECT')
      AND has_column_privilege('raft_server_search_ro', 'app_artifacts.versions', 'item_id', 'SELECT')
      AND has_column_privilege('raft_server_search_ro', 'app_artifacts.comments', 'item_id', 'SELECT')
      AND has_column_privilege('raft_server_search_ro', 'app_artifacts.blobs', 'size_bytes', 'SELECT')) THEN
      RAISE EXCEPTION 'raft_server_search_ro was not granted the Artifacts purge count columns';
    END IF;
  END IF;
END $grant$;
