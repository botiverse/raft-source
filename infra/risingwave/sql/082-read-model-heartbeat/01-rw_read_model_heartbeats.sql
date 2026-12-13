-- Activity inbox_row.v2 step 3 (#raft-architecture:#70): read-model heartbeat.
-- CDC mirror of public.read_model_heartbeats. `snapshot` is the writer's
-- pg_current_snapshot()::text (coverage = pg_visible_in_snapshot, in Postgres). The server writes one row about
-- every second (cursor built in the INSERT ... SELECT on the primary); the
-- inbox snapshot reads the latest row in the SAME statement as its rows and
-- totals, so the cursor it hands out is never ahead of the content.
--
-- MUST come from the same CDC source as every inbox-state table
-- (slock_neon_cdc here; the self-hosted cluster's own source there). The
-- guarantee rests on one WAL stream applied in commit order: a heartbeat on a
-- second source would break it.
--
-- Prerequisites: the server migration that creates public.read_model_heartbeats
-- has run, and pg-source-prepare/ (grant + publication) has been applied by an
-- authorized operator. Adding a table to the source snapshots only this table.
-- Until the self-hosted cutover (#411) completes, apply on both clusters.
-- Initial load: rows come from a direct Postgres read, so until the shared
-- source passes that point the newest heartbeat can be ahead of the inbox
-- views, and a client starting from that cursor never pulls the gap
-- (rows stay wrong). Create or re-create only while no client requests
-- inbox_row.v2 from this cluster (see ../README.md, "Initial load rule").
SET BACKGROUND_DDL = true;
SET STREAMING_PARALLELISM = 1;

CREATE TABLE rw_read_model_heartbeats (
  id bigint,
  log_seq bigint,
  message_seq bigint,
  horizon bigint,
  snapshot character varying,
  created_at timestamp with time zone,
  PRIMARY KEY (id)
) FROM slock_neon_cdc TABLE 'public.read_model_heartbeats';
