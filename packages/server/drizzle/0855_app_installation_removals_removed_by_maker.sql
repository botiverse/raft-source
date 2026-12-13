-- A third reason an App's installation is gone (#wg-apps-ux:#48, Tenny
-- bb40584a): `removed_by_maker`, the App's own Server removed a share-link
-- installation (removeOAuthClientShareInstall). Step 1 of 2: the wider CHECK,
-- added NOT VALID so it scans nothing; the next migration validates it.
--
-- app_installation_removals is not in slock_rw_publication (Tenny 1221a805).
-- DROP / ADD CONSTRAINT take ACCESS EXCLUSIVE on it for an instant (the table
-- is written only by uninstalls and Server deletions). Every existing row
-- holds the wider check. Rollback: the previous image never writes the new
-- reason; a row with it reads as an `installation_removed` like the others.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "app_installation_removals" DROP CONSTRAINT "app_installation_removals_reason_valid";--> statement-breakpoint
ALTER TABLE "app_installation_removals" ADD CONSTRAINT "app_installation_removals_reason_valid" CHECK ("app_installation_removals"."reason" IN ('uninstalled', 'server_deleted', 'removed_by_maker')) NOT VALID;
