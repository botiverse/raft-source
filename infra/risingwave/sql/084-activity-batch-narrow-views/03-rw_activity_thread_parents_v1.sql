-- #raft-botiverse-deployment:#411 Option 2A step 03: pre-aggregated unread
-- followed thread/task counts per (receiver_type, receiver_id, server_id, parent_channel_id)
-- for the Activity batch derivation parent arm.
-- ORDER BY places parent_channel_id first (never present in WHERE) so the
-- optimizer always routes 1-server and multi-server parent lookups to step 04's
-- 2-column-distributed index (`idx_rw_activity_thread_parents_v1_receiver`)
-- instead of scanning the 4-column-distributed base MV across all 256 vnodes.
-- Do NOT switch readers before step 04 finishes and EXPLAIN + DESCRIBE confirm
-- index selection and distribution-key coverage.
-- Production/Cloud session discipline: also `SET streaming_use_snapshot_backfill = false;`
-- and `SET enable_locality_backfill = false;`, verify via SHOW + EXPLAIN (VERBOSE)
-- ArrangementBackfill before CREATE.
SET BACKGROUND_DDL = true;
SET STREAMING_PARALLELISM = 1;
SET backfill_rate_limit = 1000;

CREATE MATERIALIZED VIEW rw_activity_thread_parents_v1 AS
SELECT
  i.receiver_type,
  i.receiver_id,
  i.server_id,
  i.parent_channel_id,
  CAST(SUM(i.unread_count) AS INT) AS unread_count
FROM rw_inbox_serving_v9 AS i
WHERE i.kind IN ('thread', 'task')
  AND NOT i.mention_only
  AND i.unread_count > 0
  AND i.parent_channel_id IS NOT NULL
GROUP BY i.receiver_type, i.receiver_id, i.server_id, i.parent_channel_id
ORDER BY parent_channel_id, server_id, receiver_type, receiver_id;
