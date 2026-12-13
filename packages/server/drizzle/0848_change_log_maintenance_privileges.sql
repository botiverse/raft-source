-- schema-snapshot: unchanged (partition maintenance function only)
CREATE OR REPLACE FUNCTION public.change_log_maintain(ahead_days integer DEFAULT 14, keep_days integer DEFAULT 8, allow_drop boolean DEFAULT false)
RETURNS TABLE (action text, partition_name text)
LANGUAGE plpgsql
SET search_path = public, pg_catalog, pg_temp
AS $change_log_maintain$
DECLARE
  today date := (now() AT TIME ZONE 'UTC')::date;
  d date;
  part text;
  lo timestamptz;
  hi timestamptz;
  child record;
  child_day date;
BEGIN
  -- The runtime may request the normal retention job, not arbitrary owner DDL.
  IF ahead_days IS DISTINCT FROM 14 OR keep_days IS DISTINCT FROM 8 OR allow_drop IS NULL THEN
    RAISE EXCEPTION 'Unsupported change_log maintenance window' USING ERRCODE = '22023';
  END IF;
  FOR d IN SELECT generate_series(today - 1, today + ahead_days, interval '1 day')::date LOOP
    part := 'change_log_p' || to_char(d, 'YYYYMMDD');
    CONTINUE WHEN to_regclass(format('public.%I', part)) IS NOT NULL;
    lo := d::timestamp AT TIME ZONE 'UTC';
    hi := (d + 1)::timestamp AT TIME ZONE 'UTC';
    IF EXISTS (SELECT 1 FROM public.change_log_default WHERE created_at >= lo AND created_at < hi) THEN
      action := 'skipped_default_has_rows'; partition_name := part; RETURN NEXT;
      CONTINUE;
    END IF;
    BEGIN
      EXECUTE format('CREATE TABLE public.%I (LIKE public.change_log INCLUDING DEFAULTS INCLUDING CONSTRAINTS)', part);
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (created_at >= %L AND created_at < %L)',
        part, part || '_range', lo, hi);
      EXECUTE format('ALTER TABLE public.change_log ATTACH PARTITION public.%I FOR VALUES FROM (%L) TO (%L)', part, lo, hi);
      EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', part, part || '_range');
      action := 'created'; partition_name := part; RETURN NEXT;
    EXCEPTION WHEN lock_not_available THEN
      action := 'lock_busy'; partition_name := part; RETURN NEXT;
    END;
  END LOOP;
  IF NOT allow_drop THEN
    RETURN;
  END IF;
  PERFORM set_config('lock_timeout', '100ms', true);
  FOR child IN
    SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE c.relnamespace = 'public'::regnamespace AND i.inhparent = 'public.change_log'::regclass AND c.relname ~ '^change_log_p[0-9]{8}$'
  LOOP
    child_day := to_date(substr(child.relname, 13), 'YYYYMMDD');
    CONTINUE WHEN child_day + 1 > today - keep_days;
    BEGIN
      EXECUTE format('ALTER TABLE public.change_log DETACH PARTITION public.%I', child.relname);
      action := 'detached'; partition_name := child.relname; RETURN NEXT;
    EXCEPTION WHEN lock_not_available THEN
      action := 'lock_busy'; partition_name := child.relname; RETURN NEXT;
      CONTINUE;
    END;
    -- Detached: no longer part of change_log, so dropping it locks nothing writers use.
    EXECUTE format('DROP TABLE public.%I', child.relname);
    action := 'dropped'; partition_name := child.relname; RETURN NEXT;
  END LOOP;
  -- A day detached on an earlier run whose DROP did not happen.
  FOR child IN
    SELECT c.relname FROM pg_class c
    WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND c.relname ~ '^change_log_p[0-9]{8}$'
      AND NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid)
  LOOP
    EXECUTE format('DROP TABLE public.%I', child.relname);
    action := 'dropped'; partition_name := child.relname; RETURN NEXT;
  END LOOP;
END
$change_log_maintain$;--> statement-breakpoint
ALTER FUNCTION public.change_log_maintain(integer, integer, boolean) SECURITY DEFINER;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.change_log_maintain(integer, integer, boolean) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.change_log_maintain(integer, integer, boolean) TO slock_server_rw;--> statement-breakpoint
-- Fail closed if creator defaults or an earlier explicit grant included another role.
DO $acl$
BEGIN
  IF EXISTS (
    SELECT FROM pg_proc p, LATERAL aclexplode(p.proacl) a
    WHERE p.oid = 'public.change_log_maintain(integer, integer, boolean)'::regprocedure
      AND a.grantee NOT IN (p.proowner, 'slock_server_rw'::regrole)
  ) THEN
    RAISE EXCEPTION 'Unexpected EXECUTE grantee on change_log_maintain';
  END IF;
END
$acl$;
