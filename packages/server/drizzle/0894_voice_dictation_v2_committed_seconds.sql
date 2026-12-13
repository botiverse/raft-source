-- migration: transaction_timeout=5s
-- Raft-internal voice dictation (#wg-live:#67): record actual committed v2/v3
-- dictation seconds separately from legacy v1 permit upper-bound estimates.
--
-- Additive NOT NULL integer with constant DEFAULT 0: catalog-only on Postgres
-- 11+ (no table rewrite, no scan). Older servers ignore the column cleanly.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "voice_dictation_quota_buckets" ADD COLUMN "v2_committed_seconds" integer DEFAULT 0 NOT NULL;
