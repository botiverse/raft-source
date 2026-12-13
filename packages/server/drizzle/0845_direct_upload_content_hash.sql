-- sha256 of agent direct uploads (#wg-agent-migration:#32, part 2 step 0):
-- a direct upload's bytes go straight to object storage, so a worker reads
-- them back after completion and writes attachment_objects.content_hash.
-- These columns are its queue; every existing row stays null (no backfill:
-- older uploads keep a null hash, which later steps treat as unknown).
--
-- Locks: ADD COLUMN without a default and with a constant default are
-- catalog-only; the partial index matches no existing row. All take ACCESS
-- EXCLUSIVE / SHARE on attachment_upload_sessions (one row per direct upload)
-- until commit. 2s lock wait, then the deploy retries.
-- Rolling deploy: an older replica never reads or writes the columns; an
-- upload it completes keeps a null state and so a null hash.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "attachment_upload_sessions" ADD COLUMN "content_hash_state" text;--> statement-breakpoint
ALTER TABLE "attachment_upload_sessions" ADD COLUMN "content_hash_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "attachment_upload_sessions" ADD COLUMN "content_hash_lease_expires_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "idx_attachment_upload_sessions_content_hash_pending" ON "attachment_upload_sessions" USING btree ("content_hash_lease_expires_at","completed_at") WHERE "attachment_upload_sessions"."content_hash_state" = 'pending';
