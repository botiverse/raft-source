-- PG source preparation, not RisingWave DDL or a server migration.
-- Existing authorized operator only, after target/role/publication review.
-- psql -X -v ON_ERROR_STOP=1 -v cdc_role=... -v publication=... -f <this file>
-- One reviewed change per invocation; save pre/post catalog receipts (preflight.sql).
-- Run after the server migration that creates public.read_model_heartbeats.
-- Must be the publication of the SAME source that carries the inbox-state
-- tables (see 01-rw_read_model_heartbeats.sql).
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
-- Stop if already published: review the existing entry; do not drop or replace it.
ALTER PUBLICATION :"publication" ADD TABLE public.read_model_heartbeats;
COMMIT;
