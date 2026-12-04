-- Retire Raft Code, step 2 of 2 (#proj-raft-code:009a5901; step 1 #17041), file 2 of 4:
-- drop the foreign keys from the code_* tables to daemons, so the table drop in
-- raft_code_tables_drop locks only the code_* tables (one hot table per file,
-- scripts/ci/release-risk/hot-table-locks.ts; the Wiki drop is the pattern).
-- Must not reach production before a release carrying #17041: 1.40.0 still
-- sweeps code_sessions and purges all three tables.
-- schema-snapshot: unchanged (the last file of the four carries the schema change)
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
ALTER TABLE IF EXISTS "code_sessions" DROP CONSTRAINT IF EXISTS "code_sessions_machine_id_daemons_id_fk";
