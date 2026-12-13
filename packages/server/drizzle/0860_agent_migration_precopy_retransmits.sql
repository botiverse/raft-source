-- Two-pass agent migration, pass 2's authoritative check (#wg-agent-migration:#32
-- §00.6 (1), flag agent_migration_precopy_v0): the retransmit rounds a target
-- asks for when its merged staging does not match the source's final manifest
-- (at most 2 per generation; final-manifest indexes, never paths), with the
-- chunks the source uploaded for each and its control. Every existing row
-- stays null: no move asks for one until a Computer advertises the
-- capability migration:target-precopy-v1 and the flag is on.
--
-- Locks: ADD COLUMN without a default is catalog-only; it takes ACCESS
-- EXCLUSIVE on agent_migrations until commit. 2s lock wait, then the deploy
-- retries.
-- Rolling deploy: an older replica never reads or writes the column; its
-- retransmit routes do not exist, so a target meeting one fails that move
-- before the flip, as a mismatch with no rounds left would.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "agent_migrations" ADD COLUMN "precopy_retransmits" jsonb;