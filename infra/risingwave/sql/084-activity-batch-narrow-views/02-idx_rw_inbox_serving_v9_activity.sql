-- #raft-botiverse-deployment:#411 Option 2A step 02: narrow expression covering
-- index on rw_inbox_serving_v9 for the Activity batch derivation trigger_row arm.
-- Drops all three wide message preview columns and keys directly on
-- (receiver_type, receiver_id, server_id, COALESCE(thread_channel_id, channel_id))
-- with DISTRIBUTED BY (receiver_type, receiver_id) for a single-vnode point lookup.
-- Production/Cloud session discipline: also `SET streaming_use_snapshot_backfill = false;`
-- and `SET enable_locality_backfill = false;`, verify via SHOW + EXPLAIN (VERBOSE)
-- ArrangementBackfill before CREATE.
SET BACKGROUND_DDL = true;
SET STREAMING_PARALLELISM = 1;
SET backfill_rate_limit = 1000;

CREATE INDEX idx_rw_inbox_serving_v9_activity
ON rw_inbox_serving_v9(receiver_type, receiver_id, server_id, COALESCE(thread_channel_id, channel_id))
INCLUDE(kind, channel_type, channel_id, thread_channel_id, parent_channel_id, unread_count, last_read_seq, mention_only)
DISTRIBUTED BY (receiver_type, receiver_id);
