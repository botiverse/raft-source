-- Activity inbox_row.v2 step 3 (#raft-architecture:#70): the latest heartbeat.
-- At most one row: the max id (bigserial, assigned by Postgres), never by a
-- clock. The server reads it as
--   SELECT ... FROM rw_read_model_heartbeat_latest ORDER BY id DESC LIMIT 1
-- inside the same statement as the inbox rows and totals (one statement reads
-- every MV at one committed epoch). Age = server clock - created_at; older
-- than 15 s means no syncCursor. Pruning deletes rows older than 1 h upstream;
-- the TopN state keeps only the top row, so deletes below it are cheap.
-- Prerequisite: 01-rw_read_model_heartbeats.sql.
SET BACKGROUND_DDL = true;
SET STREAMING_PARALLELISM = 1;

CREATE MATERIALIZED VIEW rw_read_model_heartbeat_latest AS
SELECT id, log_seq, message_seq, horizon, snapshot, created_at
FROM rw_read_model_heartbeats
ORDER BY id DESC
LIMIT 1;
