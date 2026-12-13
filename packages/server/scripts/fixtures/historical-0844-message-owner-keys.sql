-- schema-snapshot: unchanged (private schema, accessed only through qualified SQL)
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE SCHEMA message_keys;--> statement-breakpoint
REVOKE ALL ON SCHEMA message_keys FROM PUBLIC;--> statement-breakpoint
CREATE TABLE message_keys.message_owner_keys (
  owner_server_id uuid NOT NULL,
  key_version bigint NOT NULL CHECK (key_version > 0),
  key_state text NOT NULL CHECK (key_state IN ('active', 'decrypt_only', 'retired')),
  wrapping_key_arn text NOT NULL CHECK (length(wrapping_key_arn) > 0),
  wrapped_key bytea NOT NULL CHECK (octet_length(wrapped_key) > 0),
  PRIMARY KEY (owner_server_id, key_version)
);--> statement-breakpoint
CREATE UNIQUE INDEX message_owner_keys_one_active
  ON message_keys.message_owner_keys (owner_server_id) WHERE key_state = 'active';--> statement-breakpoint
REVOKE ALL ON message_keys.message_owner_keys FROM PUBLIC;--> statement-breakpoint
DO $permissions$
DECLARE
  reader name;
  backend name := 'slock_server_rw';
BEGIN
  IF current_user <> COALESCE(to_regrole('neondb_owner')::text, current_user)
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = backend)
     OR pg_has_role(backend, current_user, 'MEMBER') THEN
    RAISE EXCEPTION 'A separate data-only message backend login is required';
  END IF;
  -- Global creator defaults also apply inside a freshly created schema.
  FOR reader IN SELECT DISTINCT rolname FROM pg_class c,
    LATERAL aclexplode(c.relacl) acl JOIN pg_roles r ON r.oid = acl.grantee
    WHERE c.oid = 'message_keys.message_owner_keys'::regclass AND r.oid <> c.relowner
  LOOP
    EXECUTE format('REVOKE ALL ON message_keys.message_owner_keys FROM %I', reader);
  END LOOP;
  EXECUTE format('GRANT USAGE ON SCHEMA message_keys TO %I', backend);
  EXECUTE format('GRANT SELECT, INSERT ON message_keys.message_owner_keys TO %I', backend);
  -- PostgreSQL requires UPDATE on at least one column for SELECT ... FOR SHARE.
  EXECUTE format('GRANT UPDATE (key_state) ON message_keys.message_owner_keys TO %I', backend);
END
$permissions$;--> statement-breakpoint
CREATE FUNCTION message_keys.assert_owner_key_access(backend regrole) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $assert$
DECLARE
  key_table oid := 'message_keys.message_owner_keys'::regclass;
  table_owner oid := (SELECT relowner FROM pg_class WHERE oid = key_table);
  unexpected name;
  extra_table_rights text := 'DELETE,TRUNCATE,REFERENCES,TRIGGER';
  all_table_rights text;
  col record;
BEGIN
  IF current_setting('server_version_num')::integer >= 170000 THEN
    extra_table_rights := extra_table_rights || ',MAINTAIN';
  END IF;
  all_table_rights := 'SELECT,INSERT,UPDATE,' || extra_table_rights;
  IF EXISTS (SELECT FROM pg_auth_members m WHERE member = backend::oid
        OR (roleid = backend::oid AND NOT (
          member = table_owner AND admin_option
          AND (to_jsonb(m)->>'inherit_option')::boolean IS FALSE
          AND (to_jsonb(m)->>'set_option')::boolean IS FALSE
        )))
     OR EXISTS (SELECT FROM pg_roles WHERE oid = backend::oid
          AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
     OR has_table_privilege(backend, key_table, extra_table_rights || ',UPDATE')
     OR NOT has_table_privilege(backend, key_table, 'SELECT')
     OR NOT has_table_privilege(backend, key_table, 'INSERT')
     OR NOT has_schema_privilege(backend, 'message_keys', 'USAGE') THEN
    RAISE EXCEPTION 'Unexpected effective privileges for message backend';
  END IF;
  FOR col IN SELECT attname, attnum FROM pg_attribute WHERE attrelid = key_table AND attnum > 0 AND NOT attisdropped LOOP
    IF has_column_privilege(backend, key_table, col.attnum, 'UPDATE') <> (col.attname = 'key_state') THEN
      RAISE EXCEPTION 'Unexpected column privileges for message backend';
    END IF;
  END LOOP;
  IF backend::oid = table_owner OR pg_has_role(backend, table_owner, 'MEMBER')
     OR has_schema_privilege(backend, 'message_keys', 'CREATE') THEN
    RAISE EXCEPTION 'Message backend has ownership or schema creation rights';
  END IF;
  IF EXISTS (SELECT FROM pg_publication_tables
             WHERE schemaname = 'message_keys' AND tablename = 'message_owner_keys') THEN
    RAISE EXCEPTION 'Message owner keys belong to a publication';
  END IF;
  IF EXISTS (
    WITH acl_entries AS (
      SELECT n.nspacl AS acl FROM pg_namespace n WHERE n.oid = 'message_keys'::regnamespace
      UNION ALL SELECT c.relacl FROM pg_class c WHERE c.relnamespace = 'message_keys'::regnamespace
      UNION ALL SELECT a.attacl FROM pg_attribute a WHERE a.attrelid = key_table
    )
    SELECT FROM acl_entries CROSS JOIN LATERAL aclexplode(acl) grant_entry
    WHERE grant_entry.grantee NOT IN (backend::oid, table_owner)
      AND NOT EXISTS (SELECT FROM pg_roles WHERE oid = grant_entry.grantee
        AND rolname IN ('cloud_admin', 'neon_service'))
       OR (grant_entry.grantee = backend::oid AND grant_entry.is_grantable)
  ) THEN RAISE EXCEPTION 'Unexpected explicit privilege in message_keys'; END IF;
  SELECT actor.rolname INTO unexpected
    FROM pg_roles actor JOIN pg_roles reachable
      ON actor.oid = reachable.oid OR pg_has_role(actor.oid, reachable.oid, CASE WHEN current_setting('server_version_num')::integer >= 160000 THEN 'SET' ELSE 'MEMBER' END)
    WHERE actor.rolcanlogin
      AND actor.oid NOT IN (backend::oid, table_owner)
      AND actor.rolname NOT IN ('cloud_admin', 'neon_service')
      AND (has_table_privilege(reachable.oid, key_table,
             all_table_rights)
        OR has_schema_privilege(reachable.oid, 'message_keys', 'USAGE,CREATE')
        OR EXISTS (SELECT FROM pg_class seq WHERE seq.relnamespace = 'message_keys'::regnamespace
          AND CASE WHEN seq.relkind = 'S' THEN has_sequence_privilege(reachable.oid, seq.oid, 'SELECT,USAGE,UPDATE') ELSE false END)
        OR has_any_column_privilege(reachable.oid, key_table, 'SELECT,INSERT,UPDATE,REFERENCES'))
    LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'Unexpected message key table privilege for %', unexpected; END IF;
END
$assert$;--> statement-breakpoint
REVOKE ALL ON FUNCTION message_keys.assert_owner_key_access(regrole) FROM PUBLIC;--> statement-breakpoint
SELECT message_keys.assert_owner_key_access('slock_server_rw'::regrole);
