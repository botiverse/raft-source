-- RBAC #73: parallel generation. One object per execution step.
-- No serving switch or old-object drop in this build.
-- Production: reviewed DDL window, fresh capacity/watch baseline, clean checkout.
-- Before next object: rw_ddl_progress empty, this object catalog-visible,
-- direct dependencies bind, receipt records artifact SHA and Git commit.
--
-- #raft-architecture:#76: rw_message_target_v3 (063-unified-inbox-chain.sql)
-- plus the unread kind columns (01). Everything else is byte-identical to v3.
-- Named v5, not v4: rw_message_target_v4 was the retired, never-deployed
-- task-anchor generation of 078 (scripts/dev/raftdev-risingwave.test.ts keeps
-- that name out of the bootstrap), and names are permanent. Read by the
-- unread arms 13-16 of this generation. rw_target_latest_v4 stays on v3.
-- Backfills from the whole message table, like v3: include it in the
-- capacity ledger, duration estimate and watcher baseline.
-- Needs 01 (the columns on rw_messages).
SET BACKGROUND_DDL = true;
SET STREAMING_PARALLELISM = 1;
SET backfill_rate_limit = 1000;

CREATE MATERIALIZED VIEW rw_message_target_v5 AS
WITH proj AS (
  SELECT s.local_channel_id, s.server_id, j.canonical_channel_id
  FROM rw_joint_channel_servers AS s
  JOIN rw_joint_channels AS j ON j.id = s.joint_channel_id
  WHERE s.status = 'active' AND j.status = 'active'
), chan_map AS (
  SELECT c.id AS storage_id, c.id AS target_id
  FROM rw_channels AS c
  LEFT JOIN proj AS p ON p.local_channel_id = c.id
  WHERE c.deleted_at IS NULL AND c.archived_at IS NULL AND p.local_channel_id IS NULL
  UNION ALL
  SELECT p.canonical_channel_id AS storage_id, p.local_channel_id AS target_id FROM proj AS p
)
SELECT map.target_id, m.seq, m.created_at, m.sender_type, m.sender_id,
       m.message_type, m.causal_actor_type, m.causal_actor_id, m.system_subtype,
       m.counts_unread, m.agent_only, m.quiet_for_people
FROM rw_messages AS m
JOIN chan_map AS map ON m.channel_id = map.storage_id;
