-- app_installation_removals_reason_valid, step 2 of 2: validate the CHECK the
-- previous migration added NOT VALID (`removed_by_maker` added). Every row
-- already holds it: the old check was narrower. VALIDATE CONSTRAINT takes
-- SHARE UPDATE EXCLUSIVE: it scans while reads and writes continue, in its own
-- deploy transaction.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '60s';--> statement-breakpoint
ALTER TABLE "app_installation_removals" VALIDATE CONSTRAINT "app_installation_removals_reason_valid";
