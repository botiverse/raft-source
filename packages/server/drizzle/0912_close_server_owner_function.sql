-- schema-snapshot: unchanged (an owner function and a trigger only)
-- Only the owner sets servers.deleted_at, and closing sets it to the database
-- clock (#proj-deploy:#78; the follow-up named in
-- closed_server_purge_agent_events). The closed-server purge's owner
-- functions (purge_closed_server_*) erase a server's audit rows only when
-- deleted_at is older than pg_catalog.now() - 30 days. Before this, the
-- runtime role could write deleted_at itself, back-date it and open that gate
-- for any live server. Now:
--   - close_server(id), an owner SECURITY DEFINER function, is the one way
--     the runtime closes a server: deleted_at := now(), only from NULL, never
--     for joint storage. It returns the new deleted_at (NULL when the server
--     is missing, joint storage or already closed).
--   - servers_deleted_at_owner_only, a BEFORE INSERT OR UPDATE OF deleted_at
--     trigger, refuses (42501) anyone but the table's owner (found at run
--     time from pg_class.relowner, exact equality with current_user, no
--     membership) who inserts a row with deleted_at set or changes it. Owner
--     functions run as the owner, and so do migrations.
-- So purging a live server's audit rows takes closing it, through the one
-- path that records it, and waiting the whole 30 days by the database clock:
-- visible and slow.
--
-- Why purge_state, purge_lease_* and purged_at stay runtime-writable: the
-- gate also needs deleted_at older than 30 days by the database clock, which
-- the runtime can no longer fake. A runtime that forges purge_state or a lease
-- reaches only servers that really closed 30+ days ago, whose audit rows the
-- purge is due to delete anyway; forging purged_at or clearing the state only
-- closes the gate.
--
-- No reopen exists (nothing in the code clears servers.deleted_at). A future
-- reopen must be an owner function that clears deleted_at and the purge
-- state (purge_state, purge_lease_until, purge_lease_token) together, and
-- refuses once purge_state is rows_deleted or done.
--
-- Production runs as the owner until the runtime connects as slock_server_rw,
-- so the trigger refuses nothing there yet; the close already goes through
-- close_server. Rollback: the previous image updates deleted_at directly,
-- which works for as long as it runs as the owner.
--
-- Locks: CREATE TRIGGER takes SHARE ROW EXCLUSIVE on servers (a hot table;
-- blocks writes, not reads) for the catalog change only: wait at most 2 s
-- (the deploy retries). servers is the only hot table here.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.close_server(server_id uuid)
RETURNS timestamp with time zone
LANGUAGE plpgsql
SECURITY DEFINER
-- `public` is on the path only for the triggers the UPDATE fires on servers
-- (paid_lifecycle_servers_dirty, servers_public_changed_at), whose functions
-- name their tables and paid_lifecycle_dirty_server() unqualified and inherit
-- this search_path, as in ffa_change_server_plan. pg_catalog stays first and
-- every reference below is schema-qualified.
SET search_path = pg_catalog, public, pg_temp
AS $close_server$
DECLARE
  closed_at timestamp with time zone;
BEGIN
  IF server_id IS NULL THEN
    RAISE EXCEPTION 'No server to close' USING ERRCODE = '22023';
  END IF;
  UPDATE public.servers s SET deleted_at = pg_catalog.now()
   WHERE s.id = server_id AND s.deleted_at IS NULL AND s.kind <> 'joint_storage'
  RETURNING s.deleted_at INTO closed_at;
  RETURN closed_at;
END
$close_server$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.close_server(uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.close_server(uuid) TO slock_server_rw;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.servers_deleted_at_owner_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $deleted_at_owner_only$
BEGIN
  IF (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) = current_user THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Only close_server closes a server' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'Only close_server closes a server' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$deleted_at_owner_only$;--> statement-breakpoint
-- Tidiness only: a trigger's firing checks no EXECUTE privilege.
REVOKE ALL ON FUNCTION public.servers_deleted_at_owner_only() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER servers_deleted_at_owner_only
  BEFORE INSERT OR UPDATE OF deleted_at ON public.servers
  FOR EACH ROW EXECUTE FUNCTION public.servers_deleted_at_owner_only();--> statement-breakpoint
DO $owner_only$
DECLARE
  rel regclass := to_regclass('public.servers');
  fn regprocedure;
BEGIN
  IF rel IS NULL THEN RAISE EXCEPTION 'servers is missing'; END IF;
  IF (SELECT relowner FROM pg_class WHERE oid = rel) <> to_regrole(quote_ident(current_user)) THEN
    RAISE EXCEPTION 'Run as the owner of servers';
  END IF;
  IF to_regrole('slock_server_rw') IS NULL THEN RAISE EXCEPTION 'slock_server_rw is missing'; END IF;
  -- Fail closed: both owned by the owner with a fixed search_path; close_server
  -- a definer callable by the owner and the runtime only, the trigger function
  -- an invoker that PUBLIC cannot call.
  FOREACH fn IN ARRAY ARRAY[
    'public.close_server(uuid)'::regprocedure,
    'public.servers_deleted_at_owner_only()'::regprocedure
  ] LOOP
    IF NOT EXISTS (
      SELECT FROM pg_proc p WHERE p.oid = fn
        AND p.prosecdef = (fn = 'public.close_server(uuid)'::regprocedure)
        AND p.proowner = to_regrole(quote_ident(current_user))
        AND p.proconfig = CASE WHEN fn = 'public.close_server(uuid)'::regprocedure
          THEN ARRAY['search_path=pg_catalog, public, pg_temp']
          ELSE ARRAY['search_path=pg_catalog, pg_temp'] END
    ) THEN
      RAISE EXCEPTION 'Unexpected owner, security or search_path on %', fn;
    END IF;
    IF EXISTS (
      SELECT FROM pg_proc p, LATERAL aclexplode(p.proacl) a
      WHERE p.oid = fn AND a.grantee <> p.proowner
        AND NOT (fn = 'public.close_server(uuid)'::regprocedure AND a.grantee = 'slock_server_rw'::regrole)
    ) OR has_function_privilege('public', fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected EXECUTE grantee on %', fn;
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT FROM pg_trigger t WHERE t.tgrelid = rel AND t.tgname = 'servers_deleted_at_owner_only'
      AND t.tgfoid = 'public.servers_deleted_at_owner_only()'::regprocedure AND t.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'servers_deleted_at_owner_only is missing or disabled';
  END IF;
END
$owner_only$;
