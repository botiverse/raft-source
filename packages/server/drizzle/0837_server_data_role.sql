-- schema-snapshot: unchanged (role grants only)
-- Neon uses neondb_owner. A disposable standalone installation uses its
-- migration identity as the creator of future tables.
DO $grant$
DECLARE
  owner_role name := COALESCE(to_regrole('neondb_owner')::text, current_user);
  runtime oid;
  data_schema text;
BEGIN
  IF current_user <> owner_role THEN RAISE EXCEPTION 'Run as the migration owner'; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'slock_server_rw') THEN
    CREATE ROLE slock_server_rw NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB
      NOREPLICATION NOBYPASSRLS;
  END IF;
  SELECT oid INTO STRICT runtime FROM pg_roles WHERE rolname = 'slock_server_rw'
    AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls);
  IF EXISTS (SELECT FROM pg_auth_members m WHERE member = runtime
        OR (roleid = runtime AND NOT (
          member = (SELECT oid FROM pg_roles WHERE rolname = owner_role) AND admin_option
          AND (to_jsonb(m)->>'inherit_option')::boolean IS FALSE
          AND (to_jsonb(m)->>'set_option')::boolean IS FALSE
        )))
    OR EXISTS (SELECT FROM pg_shdepend WHERE refclassid = 'pg_authid'::regclass
      AND refobjid = runtime AND deptype = 'o') THEN
    RAISE EXCEPTION 'Expected an unprivileged data role without memberships or ownership';
  END IF;
  FOREACH data_schema IN ARRAY ARRAY['public', 'app_artifacts'] LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO slock_server_rw', data_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO slock_server_rw', data_schema);
    EXECUTE format('GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA %I TO slock_server_rw', data_schema);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO slock_server_rw', owner_role, data_schema);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO slock_server_rw', owner_role, data_schema);
  END LOOP;
END
$grant$;
