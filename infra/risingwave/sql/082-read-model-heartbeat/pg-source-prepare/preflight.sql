-- Read-only source receipt, before and after each approved PG step.
-- psql variables cdc_role and publication are required; no credential values.
-- After preparation expect: table exists with replica identity 'd' on its
-- primary key (id), every expected column readable by cdc_role and published,
-- no column list and no row filter, and the publication also carries messages
-- (same source as the inbox-state tables).
BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
SELECT current_database() AS database_name,
       current_setting('server_version_num') AS server_version_num;
SELECT rolname FROM pg_roles WHERE rolname = :'cdc_role';
SELECT pubname, puballtables, pubinsert, pubupdate, pubdelete, pubtruncate
FROM pg_publication WHERE pubname = :'publication';
WITH expected(column_name) AS (VALUES
    ('id'), ('log_seq'), ('message_seq'), ('horizon'), ('snapshot'), ('created_at')
)
SELECT e.column_name,
       a.attname IS NOT NULL AS column_exists,
       format_type(a.atttypid, a.atttypmod) AS column_type,
       a.attnotnull AS not_null,
       CASE WHEN a.attname IS NOT NULL THEN
         has_column_privilege(:'cdc_role', c.oid, a.attnum, 'SELECT')
       ELSE false END AS readable,
       EXISTS (
         SELECT 1 FROM pg_publication p
         JOIN pg_publication_rel pr ON pr.prpubid = p.oid
         WHERE p.pubname = :'publication' AND pr.prrelid = c.oid
           AND (pr.prattrs IS NULL OR a.attnum = ANY(pr.prattrs::int2[]))
       ) AS published,
       c.relreplident AS replica_identity
FROM expected e
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = 'read_model_heartbeats'
LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = e.column_name
  AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY e.column_name;
-- Unexpected columns (must be none).
SELECT a.attname AS unexpected_column
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
WHERE c.relname = 'read_model_heartbeats' AND a.attnum > 0 AND NOT a.attisdropped
  AND a.attname NOT IN ('id', 'log_seq', 'message_seq', 'horizon', 'snapshot', 'created_at');
-- Published entries for this table and for messages (same publication).
SELECT t.tablename, t.attnames AS published_columns, t.rowfilter
FROM pg_publication_tables t
WHERE t.pubname = :'publication' AND t.schemaname = 'public'
  AND t.tablename IN ('read_model_heartbeats', 'messages')
ORDER BY t.tablename;
-- Primary key (the replica key).
SELECT pg_get_indexdef(i.indexrelid) AS key_definition, i.indisprimary
FROM pg_index i
JOIN pg_class c ON c.oid = i.indrelid
JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
WHERE c.relname = 'read_model_heartbeats' AND i.indisprimary;
-- Size sanity: about 3,600 rows at steady state (1/s, 1 h retention).
SELECT count(*) AS row_count, min(created_at) AS oldest, max(created_at) AS newest
FROM public.read_model_heartbeats;
COMMIT;
