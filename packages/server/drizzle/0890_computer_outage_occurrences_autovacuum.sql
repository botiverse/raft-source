-- Vacuum computer_outage_occurrences at ~2% change instead of the global 20%.
--
-- Why: every unplanned Computer disconnect opens a row and every state change
-- (pending -> notified / recovered / suppressed) is a non-HOT update, because
-- `state` is in two indexes; each leaves a dead tuple and a dead entry in all
-- eight indexes. On 2026-12-05 the table held 8.4M rows (7.2 GB with indexes)
-- and 1.14M dead tuples, below the default trigger of 20% (~1.68M), so
-- autovacuum had not run for ~20 hours. The notifier's due query walks the
-- `pending` range of idx_computer_outage_occurrences_due (state, notify_after),
-- where those dead entries collect; cold, they turned single drains into
-- 15 s reads and fed the 2026-12-05 primary stalls (#o11y-alerts:2acd2ca7).
--
-- At 0.02 (~170k dead tuples or inserts) a run comes every few hours at
-- current rates and each one is small. Not lower: past PostgreSQL's index
-- bypass (~2% of heap pages) a run scans all eight indexes (~5 GB) in full,
-- and on Neon those are cold page-server reads.
--
-- Storage parameters only: this does not run VACUUM or touch data. ALTER
-- TABLE ... SET takes SHARE UPDATE EXCLUSIVE (conflicts only with VACUUM,
-- ANALYZE and DDL, not with reads or writes); it waits at most 2 s, and a
-- timeout fails the migration, which is safe to re-run. The table is not in
-- slock_rw_publication, so RisingWave is unaffected.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "computer_outage_occurrences" SET (
	autovacuum_vacuum_scale_factor = 0.02,
	autovacuum_vacuum_insert_scale_factor = 0.02
);
