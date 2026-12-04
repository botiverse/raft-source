-- Confusable handles (#wg-rbac:#137 rule 2): the two confusable keys of every
-- person's and agent's handle (shared handleSkeleton.ts; UTS #39 skeleton on
-- the Unicode 16.0.0 confusables table) and partial unique indexes on them.
-- A new or changed handle is refused when either key equals another person's
-- (people: global), a live agent's on the same server (agents), or, across the
-- two, a member's of the agent's server (checked in the service; no index
-- spans users and agents).
--
-- Existing collisions stay: `handle_keys_exempt` rows keep their handle with
-- their keys stored (so a NEW handle confusable with them is refused) but not
-- held in the unique indexes. The keys need the confusables table, so they are
-- not computed here: every column starts NULL / false, which matches no one,
-- and `pnpm --filter @botiverse/raft-server db:backfill-handle-confusable-keys`
-- fills them after this deploy, marking exempt each row that collides with an
-- earlier one in its scope (prod 11-27: 529 of 34,811 people, 41 of 65,707
-- agents), and every personal assistant and App Bot (derived handles, exempt
-- as their creates are). Until it has run, a new handle is compared only with
-- handles written since this deploy; the rule's other parts (one script,
-- reserved names) hold from the deploy on.
--
-- Additive: nullable columns and a constant default (no rewrite). The serving
-- and rollback images neither name nor write them; a handle they write
-- meanwhile has NULL keys until the backfill (run it after the rollout).
-- Locks: ADD COLUMN takes ACCESS EXCLUSIVE on users and agents until this
-- migration commits; the index builds read 35k and 66k rows whose keys are all
-- NULL (tens of ms). Wait at most 2 s for the locks (the deploy retries).
-- Split per hot table (HOT_TABLE_LOCKS): this file takes agents only; 0831 takes users.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '10s';--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "handle_key_a" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "handle_key_b" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "handle_keys_exempt" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_agents_server_handle_key_a" ON "agents" USING btree ("server_id","handle_key_a") WHERE deleted_at is null and handle_keys_exempt = false;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_agents_server_handle_key_b" ON "agents" USING btree ("server_id","handle_key_b") WHERE deleted_at is null and handle_keys_exempt = false;
