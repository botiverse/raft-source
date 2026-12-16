-- #raft-botiverse-deployment:#411 Option 2A step 04: receiver-distributed
-- covering index on rw_activity_thread_parents_v1 so multi-server `ANY($2)`
-- parent lookups hit a single vnode per user instead of fanning out across all
-- 256 vnodes on the 4-column GROUP BY distribution key.
-- Prerequisite: 03-rw_activity_thread_parents_v1.sql Created.
-- Production/Cloud session discipline: also `SET streaming_use_snapshot_backfill = false;`
-- and `SET enable_locality_backfill = false;`, verify via SHOW + EXPLAIN (VERBOSE)
-- ArrangementBackfill before CREATE.
SET BACKGROUND_DDL = true;
SET STREAMING_PARALLELISM = 1;
SET backfill_rate_limit = 1000;

CREATE INDEX idx_rw_activity_thread_parents_v1_receiver
ON rw_activity_thread_parents_v1(receiver_type, receiver_id, server_id)
INCLUDE(parent_channel_id, unread_count)
DISTRIBUTED BY (receiver_type, receiver_id);
