-- schema-snapshot: unchanged (search_path of the change_log maintenance function only)
-- change_log_maintain (change_log_maintenance_privileges) is an owner
-- SECURITY DEFINER the runtime role may execute. It was created with
-- search_path = public, pg_catalog, pg_temp, and its body calls built-ins
-- unqualified (format, to_regclass, generate_series, set_config, to_date, ...).
-- Listing public before pg_catalog lets a function or operator in public
-- shadow those built-ins and run as the owner. Nothing can create one in
-- public today (the runtime has no CREATE there), so this is hardening: put
-- pg_catalog first, as the later definer functions do (close_server,
-- audit_tables_insert_only, the closed-server purge). Every table the body
-- names is already schema-qualified; public stays on the path only so the
-- function resolves exactly as before apart from the built-ins.
--
-- ALTER FUNCTION ... SET changes proconfig only: the body, SECURITY DEFINER,
-- owner and EXECUTE grants stay as they are (checked below).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER FUNCTION public.change_log_maintain(integer, integer, boolean) SET search_path = pg_catalog, public, pg_temp;--> statement-breakpoint
-- Fail closed: still a definer owned by the migration identity with the new
-- path, executable by the owner and the runtime role only.
DO $search_path$
DECLARE
  fn regprocedure := 'public.change_log_maintain(integer, integer, boolean)'::regprocedure;
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc p WHERE p.oid = fn
      AND p.prosecdef
      AND p.proowner = pg_catalog.to_regrole(pg_catalog.quote_ident(current_user))
      AND p.proconfig = ARRAY['search_path=pg_catalog, public, pg_temp']
  ) THEN
    RAISE EXCEPTION 'Unexpected owner, security or search_path on %', fn;
  END IF;
  IF EXISTS (
    SELECT FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
    WHERE p.oid = fn AND a.grantee NOT IN (p.proowner, 'slock_server_rw'::regrole)
  ) OR pg_catalog.has_function_privilege('public', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'Unexpected EXECUTE grantee on %', fn;
  END IF;
END
$search_path$;
