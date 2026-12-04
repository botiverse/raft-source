-- Why a Computer's key was revoked (#603): how (revoked_via, shared
-- ComputerRevokedVia), whose departure or sign-in caused it
-- (revoked_subject_user_id) and the revoke's audit operation id, written in
-- the same UPDATE that sets revoked_at (services/computerRevocationCause.ts).
-- revoked_by_user_id already names who did it. No backfill here: older
-- revoked rows stay NULL until scripts/backfill-computer-revocation-cause.ts
-- maps them from their `computer.key_revoked` audit rows
-- (docs/operations/computer-revocation-cause-backfill.md).
--
-- Lock budget: three nullable columns with no default are catalog-only. The
-- foreign key's check reads computers (a small table) once and finds only
-- NULLs, so its SHARE ROW EXCLUSIVE locks on computers and users are brief.
-- users is a hot table: 2s, so a busy lock fails the deploy step fast instead
-- of queueing writes.
--
-- Rolling deploy and rollback: the previous release never writes the columns.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "revoked_via" text;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "revoked_subject_user_id" uuid;--> statement-breakpoint
ALTER TABLE "computers" ADD COLUMN "revoked_operation_id" text;--> statement-breakpoint
ALTER TABLE "computers" ADD CONSTRAINT "computers_revoked_subject_user_id_users_id_fk" FOREIGN KEY ("revoked_subject_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
