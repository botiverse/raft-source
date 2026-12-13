-- The idle reset revoke sweep (#wg-rbac:#79, revokeIdleResetRunnerCredentials)
-- looks up each reset agent's live Computer-issued keys.
-- idx_agent_credentials_agent also holds every revoked key (about 94 per
-- agent on production): the sweep read ~106k buffers, ~66k from disk, for
-- ~1,045 agents. This index holds the live Computer-issued keys only; the old
-- index stays for every other per-agent read.
--
-- agent_credentials is large: like 0616, the index is built here only on a
-- tiny table (tests, dev), by physical size. On a larger one the migration
-- only notes it, and db:migrate:deploy then runs
--   pnpm --filter @botiverse/raft-server db:create-device-session-key-indexes
-- (CREATE INDEX CONCURRENTLY IF NOT EXISTS, then indisvalid/indisready;
-- scripts/device-session-key-indexes.ts) before the post-migration index guard.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
DO $$
BEGIN
  IF pg_relation_size('public.agent_credentials'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_agent_credentials_live_computer_by_agent" ON "agent_credentials" USING btree ("agent_id") WHERE revoked_at is null and issued_via = 'computer';
  ELSE
    RAISE NOTICE 'agent_credentials is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_agent_credentials_live_computer_by_agent';
  END IF;
END
$$;
