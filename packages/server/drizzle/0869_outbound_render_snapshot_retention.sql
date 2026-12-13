-- IM bridge outbound retention (#botiverse-raft-IM-bridge:#75; Tenny,
-- #raft-architecture:#44 615b3258 and #75 c15c279a): the message text in
-- external_outbound_deliveries.render_snapshot is cleared 7 days after the
-- delivery reaches a final state (card messages: 21 days after sending), by
-- the hourly sweep in externalOutboundSnapshotRetention.ts.
--
-- - render_snapshot_cleared_at: when the sweep cleared the row's text (NULL:
--   not cleared). Readers treat a cleared row as no longer sendable or
--   editable.
-- - idx_external_outbound_delivery_snapshot_retention: the sweep's candidates
--   only (final, not cleared yet), so its cost follows the retention window,
--   not the table's history. The other indexes lead with state and never
--   reach a final row cheaply (next_attempt_at is NULL there).
-- - external_outbound_delivery_snapshot_cleared_final: a cleared row is final
--   (accepted, skipped, revoked, not_queued) and can never go back to a
--   sendable state. Every existing row satisfies it: render_snapshot_cleared_at
--   is NULL on all of them, so it is added validated.
--
-- Plain CREATE INDEX and a validated CHECK: the table holds 72 rows in
-- production (about 1 MB) and is not in slock_rw_publication (Tenny checked
-- production read-only, #75 c15c279a), like 0851's validated CHECKs on it.
-- No row is read or written beyond the CHECK's validation scan.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "external_outbound_deliveries" ADD COLUMN "render_snapshot_cleared_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "idx_external_outbound_delivery_snapshot_retention" ON "external_outbound_deliveries" USING btree ("updated_at","id") WHERE "external_outbound_deliveries"."render_snapshot_cleared_at" IS NULL
      AND "external_outbound_deliveries"."state" IN ('accepted', 'skipped', 'revoked', 'not_queued');--> statement-breakpoint
ALTER TABLE "external_outbound_deliveries" ADD CONSTRAINT "external_outbound_delivery_snapshot_cleared_final" CHECK ("external_outbound_deliveries"."render_snapshot_cleared_at" IS NULL
      OR "external_outbound_deliveries"."state" IN ('accepted', 'skipped', 'revoked', 'not_queued'));