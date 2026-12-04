-- Retire forum-style channels (channel_thread_sort_v0), step 2 of 2: drop
-- channels.thread_sort.
--
-- schema-snapshot: unchanged (channel_thread_sort_undeclared's snapshot already lacks the column)
--
-- Safe for the serving and rollback images: #15538 (channel_thread_sort_undeclared)
-- stopped declaring, reading and writing the column, and it shipped in
-- v1.31.0; production serves a later release and rolls back to one too
-- (docs/operations/aws-ecs-canary-release.md). channel_thread_sort_undeclared
-- took the column out of change_log_channels_upd's WHEN, so no trigger names
-- it; no index or constraint uses it. Its default goes with the column.
--
-- RisingWave: production rw_channels has a fixed column list (id, server_id,
-- name, description, type, parent_message_id, created_at, archived_at,
-- archived_by_user_id, deleted_at, parent_channel_id, task_id) without
-- thread_sort (Ray, SHOW CREATE TABLE rw_channels, 2026-11-25,
-- #raft-feature-flag:#14); staging's is the same, the CDC sources have
-- auto.schema.change = false, and no materialized view names the column (see
-- channels_guest_joinable_drop). Release QA's bootstrap
-- (infra/aws-server/envs/release-qa/sql/risingwave-cdc-bootstrap.sql) copies
-- that list since #14064. So the mirror reads nothing this drops.
--
-- Locks: ACCESS EXCLUSIVE on channels for a catalog change only (dropping a
-- column rewrites and scans nothing). channels is hot: give up after 2 s
-- rather than queue reads behind a long transaction (the deploy runner
-- retries a lock timeout). IF EXISTS: a database made from another history
-- may not have the column.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
ALTER TABLE "channels" DROP COLUMN IF EXISTS "thread_sort";
