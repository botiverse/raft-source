-- Retire Raft Code, step 2 of 2 (#proj-raft-code:009a5901; step 1 #17041), file 3 of 4:
-- drop the foreign keys from the code_* tables to users, so the table drop in
-- raft_code_tables_drop locks only the code_* tables (one hot table per file,
-- scripts/ci/release-risk/hot-table-locks.ts; the Wiki drop is the pattern).
-- Must not reach production before a release carrying #17041: 1.40.0 still
-- sweeps code_sessions and purges all three tables.
-- schema-snapshot: unchanged (the last file of the four carries the schema change)
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
ALTER TABLE IF EXISTS "code_handoffs" DROP CONSTRAINT IF EXISTS "code_handoffs_owner_id_users_id_fk";--> statement-breakpoint
ALTER TABLE IF EXISTS "code_session_seen" DROP CONSTRAINT IF EXISTS "code_session_seen_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE IF EXISTS "code_sessions" DROP CONSTRAINT IF EXISTS "code_sessions_owner_id_users_id_fk";
