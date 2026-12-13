SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "personal_message_hides" (
	"user_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	CONSTRAINT "personal_message_hides_user_id_message_id_pk" PRIMARY KEY("user_id","message_id")
);
--> statement-breakpoint
ALTER TABLE "personal_message_hides" ADD CONSTRAINT "personal_message_hides_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_message_hides" ADD CONSTRAINT "personal_message_hides_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "personal_message_hides_message_idx" ON "personal_message_hides" USING btree ("message_id");--> statement-breakpoint
-- DDL, ACL revocation and the publication check commit together.
DO $guard$
DECLARE
  history_table regclass;
  reader name;
BEGIN
  IF to_regrole('neondb_owner') IS NOT NULL AND current_user <> 'neondb_owner' THEN
    RAISE EXCEPTION 'Expected neondb_owner migration identity';
  END IF;
  FOREACH history_table IN ARRAY ARRAY['public.personal_message_hides'::regclass] LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', history_table);
    FOR reader IN SELECT rolname FROM pg_roles WHERE rolname IN (
      'staging_agent_rw', 'agent_readonly', 'daily_brief_readonly', 'raft_server_search_ro',
      'dashboard_materializer_ro', 'slock_prod_reader_ray', 'slock_rw_cdc', 'slock_dist_rw_cdc'
    ) LOOP
      EXECUTE format('REVOKE ALL ON %s FROM %I', history_table, reader);
    END LOOP;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'slock_server_rw') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO slock_server_rw', history_table);
    END IF;
    IF EXISTS (SELECT FROM pg_publication_tables p JOIN pg_class c ON c.oid=history_table
      WHERE p.schemaname='public' AND p.tablename=c.relname) THEN
      RAISE EXCEPTION 'Mutation table % would be published', history_table;
    END IF;
    IF EXISTS (
      SELECT FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
      WHERE c.oid = history_table AND acl.grantee <> c.relowner
        AND acl.grantee IS DISTINCT FROM to_regrole('slock_server_rw')::oid
    ) THEN RAISE EXCEPTION 'Unexpected explicit ACL for %', history_table; END IF;
  END LOOP;
  SELECT rolname INTO reader FROM pg_roles
    WHERE rolcanlogin AND pg_has_role(oid, 'pg_read_all_data', 'MEMBER')
      AND rolname NOT IN (current_user, 'cloud_admin', 'neon_service', 'slock_dist_rw_cdc')
    LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'Unexpected cluster-wide reader %', reader; END IF;
END $guard$;
