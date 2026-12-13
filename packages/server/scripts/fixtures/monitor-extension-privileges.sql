-- Run with psql in a disposable database as a superuser. The database owner
-- must be neondb_owner with CREATEROLE and ADMIN on pg_monitor.
\set ON_ERROR_STOP on
BEGIN;
CREATE VIEW public.pg_stat_statements AS SELECT 1 AS calls;
CREATE VIEW public.pg_stat_statements_info AS SELECT 0 AS dealloc;
ALTER EXTENSION plpgsql ADD VIEW public.pg_stat_statements;
ALTER EXTENSION plpgsql ADD VIEW public.pg_stat_statements_info;
GRANT SELECT ON public.pg_stat_statements, public.pg_stat_statements_info TO PUBLIC;
SET SESSION AUTHORIZATION neondb_owner;
\ir ../../drizzle/0839_server_stats_reader.sql
ROLLBACK;
