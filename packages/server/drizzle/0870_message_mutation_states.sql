SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "message_mutation_states" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"body_revision" bigint NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_by" text,
	CONSTRAINT "message_mutation_states_revision" CHECK ("message_mutation_states"."body_revision" >= 2),
	CONSTRAINT "message_mutation_states_source" CHECK ("message_mutation_states"."deleted_by" IS NULL OR "message_mutation_states"."deleted_by" IN ('author','owner'))
);
--> statement-breakpoint
CREATE TABLE "message_revisions" (
	"message_id" uuid NOT NULL,
	"revision" bigint NOT NULL,
	"content" text,
	"body_ciphertext" "bytea",
	"key_owner_server_id" uuid,
	"editor_user_id" uuid,
	"editor_agent_id" uuid,
	"request_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"read_agent_count" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "message_revisions_message_id_revision_pk" PRIMARY KEY("message_id","revision"),
	CONSTRAINT "message_revisions_positive" CHECK ("message_revisions"."revision" > 0),
	CONSTRAINT "message_revisions_editor" CHECK (num_nonnulls("message_revisions"."editor_user_id", "message_revisions"."editor_agent_id") = 1),
	CONSTRAINT "message_revisions_representation" CHECK (num_nonnulls("message_revisions"."content", "message_revisions"."body_ciphertext") = 1),
	CONSTRAINT "message_revisions_envelope_owner" CHECK ("message_revisions"."body_ciphertext" IS NULL OR "message_revisions"."key_owner_server_id" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "message_mutation_states" ADD CONSTRAINT "message_mutation_states_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_revisions" ADD CONSTRAINT "message_revisions_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_revisions" ADD CONSTRAINT "message_revisions_editor_user_id_users_id_fk" FOREIGN KEY ("editor_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_revisions" ADD CONSTRAINT "message_revisions_editor_agent_id_agents_id_fk" FOREIGN KEY ("editor_agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "message_revisions_request" ON "message_revisions" USING btree ("message_id","request_id");--> statement-breakpoint
CREATE INDEX "message_revisions_expiry" ON "message_revisions" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "message_revisions_user_time" ON "message_revisions" USING btree ("editor_user_id","created_at");--> statement-breakpoint
CREATE INDEX "message_revisions_agent_time" ON "message_revisions" USING btree ("editor_agent_id","created_at");--> statement-breakpoint
-- DDL, ACL revocation and the publication check commit together.
DO $guard$
DECLARE
  history_table regclass;
  reader name;
BEGIN
  IF to_regrole('neondb_owner') IS NOT NULL AND current_user <> 'neondb_owner' THEN
    RAISE EXCEPTION 'Expected neondb_owner migration identity';
  END IF;
  FOREACH history_table IN ARRAY ARRAY['public.message_mutation_states'::regclass, 'public.message_revisions'::regclass] LOOP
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
END $guard$;--> statement-breakpoint
INSERT INTO public.feature_flags(key,description,randomization_unit,default_enabled,salt)
VALUES ('message_edit_delete_v0','Message editing and deletion for all participants','server',false,'message_edit_delete_v0')
ON CONFLICT (key) DO NOTHING;
