-- PG source preparation, not RisingWave DDL or a server migration.
-- Existing authorized operator only, after target/role/publication review.
-- psql -X -v ON_ERROR_STOP=1 -v cdc_role=... -v publication=... -f <this file>
-- One reviewed change per invocation; save pre/post catalog receipts (preflight.sql).
-- Run after the server migration that creates public.read_model_heartbeats.
-- Every column is published, so the grant is table-wide. The table holds only
-- sequence values, a snapshot (xmin, xmax, in-progress xids) and a timestamp:
-- nothing sensitive.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
GRANT SELECT ON TABLE public.read_model_heartbeats TO :"cdc_role";
COMMIT;
