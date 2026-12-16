-- PG source preparation, not RisingWave DDL or a server migration.
-- Existing authorized operator only, after target/role/publication review.
-- psql -X -v ON_ERROR_STOP=1 -v cdc_role=... -v publication=... -f <this file>
-- One reviewed change per invocation; save pre/post catalog receipts.
--
-- #raft-architecture:#76: the unread kind columns of messages (0795, 0798,
-- 0811), read by RW step 01. Whether it changes an effective privilege
-- depends on the target's role: record
-- has_table_privilege(:'cdc_role', 'public.messages', 'SELECT') in the pre
-- receipt.
-- - Production (checked 2026-12-10 13:01Z): slock_rw_cdc, slock_dist_rw_cdc
--   and slock_selfhosted_rw_cdc all hold table-level SELECT on messages, so
--   there this grant changes no effective privilege; it records the exact
--   published columns as the SOP requires for a column-list change.
-- - Staging: slock_rw_cdc had no table-level SELECT on messages, so 09 did
--   change its effective column privileges: it can now read the three
--   columns (cross verified 2026-12-10 12:57Z).
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
GRANT SELECT (counts_unread, agent_only, quiet_for_people) ON TABLE public.messages TO :"cdc_role";
COMMIT;
