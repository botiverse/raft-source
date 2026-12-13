-- schema-snapshot: unchanged (role grants and owner functions only)
-- agent_config_change_events and agent_operator_events become insert-only
-- for slock_server_rw too (audit_tables_insert_only left them DELETE): the
-- closed-server purge's server_rows step deletes a purged server's rows of
-- both (closedServerPurgeClassification.ts), now through these owner
-- functions, which delete only for a server the purge is finishing. As
-- closedServerPurge*.ts has it: kind 'normal', closed (deleted_at) over 30
-- days ago (CLOSED_SERVER_PURGE_AFTER_MS), not purged, purge_state
-- 'rows_deleted' (the finish, closedServerPurgeFinish.ts, whose server_rows
-- step this is, runs only there) and claimed by a run (purge_lease_token; a
-- server backing off or released has none). Anything else is refused
-- (55000), so the purge backs that server off. At most 1000 rows a call.
--
-- What this does not protect against:
--   - Insert-only does not stop a forged new record; it keeps the records
--     already written from being rewritten or erased by the runtime directly.
--   - Both tables' server_id and agent_id are ON DELETE CASCADE: a compromised
--     runtime can still erase their rows by deleting the agent or server (the
--     cascade runs as the owner). Follow-up: make audit FKs RESTRICT /
--     NO ACTION where the parent is only ever soft-deleted.
--   - The state gate below (servers.deleted_at, purge_state,
--     purge_lease_token) guards against bugs, not a malicious runtime: the
--     runtime can write those columns itself and so open the gate for any
--     server. Follow-up: stop the runtime writing servers.purge_* directly.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.purge_closed_server_agent_config_change_events(closed_server_id uuid, batch_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $purge_config_events$
DECLARE
  deleted integer;
BEGIN
  IF closed_server_id IS NULL OR batch_limit IS NULL OR batch_limit < 1 OR batch_limit > 1000 THEN
    RAISE EXCEPTION 'Unsupported closed-server purge batch' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.servers s
   WHERE s.id = closed_server_id AND s.kind = 'normal'
     AND s.deleted_at IS NOT NULL AND s.deleted_at < pg_catalog.now() - interval '30 days'
     AND s.purged_at IS NULL AND s.purge_state = 'rows_deleted' AND s.purge_lease_token IS NOT NULL
   FOR NO KEY UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Server % is not being finished by the closed-server purge', closed_server_id USING ERRCODE = '55000';
  END IF;
  DELETE FROM public.agent_config_change_events e
   WHERE e.id IN (
     SELECT r.id FROM public.agent_config_change_events r
      WHERE r.server_id = closed_server_id
      LIMIT batch_limit);
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END
$purge_config_events$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.purge_closed_server_agent_config_change_events(uuid, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.purge_closed_server_agent_config_change_events(uuid, integer) TO slock_server_rw;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.purge_closed_server_agent_operator_events(closed_server_id uuid, batch_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $purge_operator_events$
DECLARE
  deleted integer;
BEGIN
  IF closed_server_id IS NULL OR batch_limit IS NULL OR batch_limit < 1 OR batch_limit > 1000 THEN
    RAISE EXCEPTION 'Unsupported closed-server purge batch' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.servers s
   WHERE s.id = closed_server_id AND s.kind = 'normal'
     AND s.deleted_at IS NOT NULL AND s.deleted_at < pg_catalog.now() - interval '30 days'
     AND s.purged_at IS NULL AND s.purge_state = 'rows_deleted' AND s.purge_lease_token IS NOT NULL
   FOR NO KEY UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Server % is not being finished by the closed-server purge', closed_server_id USING ERRCODE = '55000';
  END IF;
  DELETE FROM public.agent_operator_events e
   WHERE e.id IN (
     SELECT r.id FROM public.agent_operator_events r
      WHERE r.server_id = closed_server_id
      LIMIT batch_limit);
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END
$purge_operator_events$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.purge_closed_server_agent_operator_events(uuid, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.purge_closed_server_agent_operator_events(uuid, integer) TO slock_server_rw;--> statement-breakpoint
DO $insert_only$
DECLARE
  owner_role name := COALESCE(to_regrole('neondb_owner')::text, current_user);
  audit_table text;
  rel regclass;
  fn regprocedure;
BEGIN
  IF current_user <> owner_role THEN RAISE EXCEPTION 'Run as the migration owner'; END IF;
  -- audit_tables_insert_only made sure the role exists.
  IF to_regrole('slock_server_rw') IS NULL THEN RAISE EXCEPTION 'slock_server_rw is missing'; END IF;
  FOREACH audit_table IN ARRAY ARRAY['agent_config_change_events', 'agent_operator_events'] LOOP
    rel := to_regclass(format('public.%I', audit_table));
    IF rel IS NULL THEN RAISE EXCEPTION 'Audit table % is missing', audit_table; END IF;
    IF (SELECT relowner FROM pg_class WHERE oid = rel) <> to_regrole(owner_role) THEN
      RAISE EXCEPTION 'Audit table % is not owned by %', audit_table, owner_role;
    END IF;
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON public.%I FROM slock_server_rw', audit_table);
    IF has_any_column_privilege('slock_server_rw', rel, 'UPDATE')
      OR has_table_privilege('slock_server_rw', rel, 'DELETE')
      OR has_table_privilege('slock_server_rw', rel, 'TRUNCATE') THEN
      RAISE EXCEPTION 'slock_server_rw can still rewrite or erase %', audit_table;
    END IF;
    IF NOT (has_table_privilege('slock_server_rw', rel, 'SELECT')
      AND has_table_privilege('slock_server_rw', rel, 'INSERT')) THEN
      RAISE EXCEPTION 'slock_server_rw can no longer record %', audit_table;
    END IF;
  END LOOP;
  -- Fail closed: owned by the owner, definer, fixed search_path, EXECUTE only
  -- for the owner and the runtime.
  FOREACH fn IN ARRAY ARRAY[
    'public.purge_closed_server_agent_config_change_events(uuid, integer)'::regprocedure,
    'public.purge_closed_server_agent_operator_events(uuid, integer)'::regprocedure
  ] LOOP
    IF NOT EXISTS (
      SELECT FROM pg_proc p WHERE p.oid = fn AND p.prosecdef
        AND p.proowner = to_regrole(owner_role)
        AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
    ) THEN
      RAISE EXCEPTION 'Unexpected owner, security or search_path on %', fn;
    END IF;
    IF EXISTS (
      SELECT FROM pg_proc p, LATERAL aclexplode(p.proacl) a
      WHERE p.oid = fn AND a.grantee NOT IN (p.proowner, 'slock_server_rw'::regrole)
    ) OR has_function_privilege('public', fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected EXECUTE grantee on %', fn;
    END IF;
  END LOOP;
END
$insert_only$;
