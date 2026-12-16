-- #raft-botiverse-deployment:#411 Option 2A step 01: per-(user, server) read
-- revision MV, eliminating per-cursor BatchLookupJoin against rw_channels on
-- the Activity batch derivation read_seq arm.
-- Preserves JOIN rw_channels so deleted or server-migrated channels match the
-- legacy inline arm 1-for-1. PK and distribution key are (user_id, server_id),
-- fully covered by `WHERE user_id = $1 AND server_id IN ($2, ...)` on both
-- RisingWave 3.0.x (Cloud) and 3.1+ (Self-Hosted) without a secondary index.
-- Production/Cloud session discipline: also `SET streaming_use_snapshot_backfill = false;`
-- and `SET enable_locality_backfill = false;`, verify via SHOW + EXPLAIN (VERBOSE)
-- ArrangementBackfill before CREATE.
SET BACKGROUND_DDL = true;
SET STREAMING_PARALLELISM = 1;
SET backfill_rate_limit = 1000;

CREATE MATERIALIZED VIEW rw_user_server_read_seq_v1 AS
SELECT
  c.user_id,
  ch.server_id,
  CAST(MAX(c.last_applied_authority_seq) AS BIGINT) AS read_seq
FROM rw_user_channel_read_cursors_v2 AS c
JOIN rw_channels AS ch ON ch.id = c.channel_id
GROUP BY c.user_id, ch.server_id
ORDER BY user_id, server_id;
