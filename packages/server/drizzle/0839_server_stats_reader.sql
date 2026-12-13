-- schema-snapshot: unchanged (statistics reader role only)
DO $monitor$
DECLARE monitor oid;
BEGIN
  IF current_user <> COALESCE(to_regrole('neondb_owner')::text,current_user) THEN
    RAISE EXCEPTION 'Run as the migration owner';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'slock_monitor') THEN
    CREATE ROLE slock_monitor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  SELECT oid INTO STRICT monitor FROM pg_roles WHERE rolname = 'slock_monitor'
    AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication);
  IF EXISTS (SELECT FROM pg_auth_members WHERE member = monitor AND (roleid <> 'pg_monitor'::regrole OR admin_option))
    OR EXISTS (SELECT FROM pg_shdepend WHERE refclassid = 'pg_authid'::regclass
      AND refobjid = monitor AND deptype IN ('o','a'))
    OR EXISTS (SELECT FROM pg_auth_members m WHERE roleid = monitor AND NOT (
      member = current_user::regrole AND admin_option
      AND (to_jsonb(m)->>'inherit_option')::boolean IS FALSE
      AND (to_jsonb(m)->>'set_option')::boolean IS FALSE)) THEN
    RAISE EXCEPTION 'Expected a statistics-only monitoring role';
  END IF;
  IF NOT pg_has_role(monitor, 'pg_monitor', 'MEMBER') THEN
    GRANT pg_monitor TO slock_monitor;
  END IF;
  IF EXISTS (SELECT FROM pg_namespace n WHERE n.nspname IN ('public','app_artifacts','message_keys')
    AND has_schema_privilege(monitor, n.oid, 'CREATE'))
    OR EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public','app_artifacts','message_keys') AND NOT EXISTS (SELECT FROM pg_depend d
          WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.objsubid = 0
            AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e')
        AND CASE
        WHEN c.relkind = 'S' THEN has_sequence_privilege(monitor,c.oid,'SELECT,UPDATE,USAGE')
        WHEN c.relkind IN ('r','p','v','m','f') THEN
          has_table_privilege(monitor,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
          OR has_any_column_privilege(monitor,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
        ELSE false END) THEN
    RAISE EXCEPTION 'Monitor has unexpected application data privileges';
  END IF;
  ALTER ROLE slock_monitor SET statement_timeout = '5s';
  ALTER ROLE slock_monitor SET default_transaction_read_only = on;
  IF NOT pg_has_role(monitor, 'pg_read_all_stats', 'USAGE') THEN
    RAISE EXCEPTION 'Monitor must inherit statistics privileges';
  END IF;
END
$monitor$;
