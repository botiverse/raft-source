-- Who set an MCP App exclusion (#wg-apps-ux:#61 PR C, Tenny 3d5aedcd / Warden ab88a004), additive.
-- An Agent's creator may turn an App off for their own Agent under the account model, and remove only
-- what they set; an admin may set or remove any.
-- - source gains 'creator' (the backfill's 'migrated_disabled', the creator's old switch, counts as
--   theirs too).
-- - creator_excluded: the creator turned it off as well. An admin's exclusion laid over a creator's
--   keeps it, so removing the admin's goes back to the creator's instead of switching the App on.
--   Set for every existing 'migrated_disabled' row.
--
-- Rollout: the previous binary never writes 'creator' and ignores the column (it has a default).
-- Locks: managed_mcp_app_exclusions is small and only read behind the flag; ACCESS EXCLUSIVE for one
-- scan (the column default needs no rewrite; the CHECK is checked once). 2 s lock wait.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "managed_mcp_app_exclusions" ADD COLUMN "creator_excluded" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "managed_mcp_app_exclusions" SET "creator_excluded" = true WHERE "source" = 'migrated_disabled';--> statement-breakpoint
ALTER TABLE "managed_mcp_app_exclusions" DROP CONSTRAINT "managed_mcp_app_exclusions_source_valid";--> statement-breakpoint
ALTER TABLE "managed_mcp_app_exclusions" ADD CONSTRAINT "managed_mcp_app_exclusions_source_valid" CHECK ("managed_mcp_app_exclusions"."source" IN ('admin', 'creator', 'migrated_disabled', 'migrated_unvouched', 'migrated_dead_pin'));
