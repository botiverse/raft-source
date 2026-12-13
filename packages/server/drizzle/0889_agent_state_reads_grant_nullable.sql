-- Agent state history (#wg-rbac:#142 revision, artin #triage msg=3a6d34ff):
-- the reader agent's own server role decides the read, not a per-pair grant.
-- New read-log rows carry no grant, so grant_id becomes nullable. Rows logged
-- under a grant keep theirs.
--
-- Catalog-only (no rewrite, no scan). agent_state_reads is a new, small table
-- that is not in slock_rw_publication, so RisingWave does not change and the
-- RW081 migration hold does not apply. Older server code writes grant_id on
-- every insert, so rolling back is safe.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "agent_state_reads" ALTER COLUMN "grant_id" DROP NOT NULL;
