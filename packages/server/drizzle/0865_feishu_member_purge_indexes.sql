-- Feishu bridge (design "飞书 bridge MVP" 6.4; peng and Tenny,
-- #botiverse-raft-IM-bridge:#72): the closed-server purge deletes a Feishu
-- registration's external members (external_actor_projections). Six keys
-- name a member, ON DELETE RESTRICT; external_message_author_facts and
-- external_addressability_projections already lead an index with theirs, and
-- these four did not, so a member's delete scanned each of these tables:
--   external_mention_facts(projection_id)
--   external_reaction_states(projection_id)
--   external_reaction_facts(projection_id), set rows only
--   external_attachment_message_facts(source_actor_projection_id), set rows only
-- closedServerPurgeClassification.db.test.ts requires an index on every
-- column that references a table the step clears.
--
-- Like 0665: built here only on a tiny table (tests, dev; production holds
-- under 200 rows in each, 32 KB at most), by physical size. On a larger one
-- the migration only notes it, and db:migrate:deploy then runs
--   pnpm --filter @botiverse/raft-server db:create-device-session-key-indexes
-- (CREATE INDEX CONCURRENTLY IF NOT EXISTS, then indisvalid/indisready;
-- scripts/device-session-key-indexes.ts) before the post-migration index guard.
-- Additive only: until an index is built, a delete scans as before.
--
-- Publication: none of these four tables (nor external_actor_projections) is
-- in slock_rw_publication (Tenny checked production read-only, #72 c12fbecb).
-- No row is read or written. Queue number 0865 (#raft-architecture:#44).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
DO $$
BEGIN
  IF pg_relation_size('public.external_mention_facts'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_external_mention_fact_projection" ON "external_mention_facts" USING btree ("projection_id");
  ELSE
    RAISE NOTICE 'external_mention_facts is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_external_mention_fact_projection';
  END IF;
  IF pg_relation_size('public.external_reaction_states'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_external_reaction_state_projection" ON "external_reaction_states" USING btree ("projection_id");
  ELSE
    RAISE NOTICE 'external_reaction_states is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_external_reaction_state_projection';
  END IF;
  IF pg_relation_size('public.external_reaction_facts'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_external_reaction_fact_projection" ON "external_reaction_facts" USING btree ("projection_id") WHERE projection_id IS NOT NULL;
  ELSE
    RAISE NOTICE 'external_reaction_facts is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_external_reaction_fact_projection';
  END IF;
  IF pg_relation_size('public.external_attachment_message_facts'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_external_attachment_source_actor" ON "external_attachment_message_facts" USING btree ("source_actor_projection_id") WHERE source_actor_projection_id IS NOT NULL;
  ELSE
    RAISE NOTICE 'external_attachment_message_facts is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_external_attachment_source_actor';
  END IF;
END
$$;
