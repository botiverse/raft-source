-- Retire Raft Code, step 2 of 2 (#proj-raft-code:009a5901; step 1 #17041), file 4 of 4:
-- drop the three tables and the raft_code_v0 flag. #17041 removed every reader
-- and writer: the routes, the halt sweep, account deletion and closed-server
-- purge no longer name these tables. Must not reach production before a release
-- carrying #17041: 1.40.0 still sweeps code_sessions and purges all three.
--
-- raft_code_servers_fks_drop, raft_code_daemons_fks_drop and
-- raft_code_users_fks_drop already dropped every foreign key to another table,
-- so this locks only the code_* tables. IF EXISTS skips a wrong constraint name
-- in silence, so check first. Children before parents; no CASCADE, so an
-- unexpected dependent object fails the migration instead of going with it.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class child ON child.oid = c.conrelid
    JOIN pg_class parent ON parent.oid = c.confrelid
    WHERE c.contype = 'f'
      AND child.relname IN ('code_handoffs', 'code_session_seen', 'code_sessions')
      AND parent.relname NOT IN ('code_handoffs', 'code_session_seen', 'code_sessions')
  ) THEN
    RAISE EXCEPTION 'a code_* table still has a foreign key to another table: the fks_drop migrations missed it';
  END IF;
END $$;--> statement-breakpoint
DROP TABLE IF EXISTS "code_handoffs";--> statement-breakpoint
DROP TABLE IF EXISTS "code_session_seen";--> statement-breakpoint
DROP TABLE IF EXISTS "code_sessions";--> statement-breakpoint
-- The raft_code_v0 flag (its rules cascade), bumping the global config version
-- as other retirements do (retire_channel_thread_sort_flag). Running it again
-- changes nothing.
WITH "removed" AS (
  DELETE FROM "feature_flags" WHERE "key" = 'raft_code_v0' RETURNING "key"
)
INSERT INTO "feature_flag_config_versions" ("scope", "version", "updated_at", "updated_by", "last_audit_event_id")
SELECT 'global', 1, now(), 'migration:retire-raft-code', NULL FROM "removed"
ON CONFLICT ("scope") DO UPDATE SET
  "version" = "feature_flag_config_versions"."version" + 1,
  "updated_at" = now(),
  "updated_by" = 'migration:retire-raft-code',
  "last_audit_event_id" = NULL;
