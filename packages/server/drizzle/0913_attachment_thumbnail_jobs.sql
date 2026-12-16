-- Multipart thumbnail retry (#raft-architecture:#75 step 3, design §3.4).
-- One new, empty table: a multipart upload whose inline thumbnail was lost to
-- a busy or unrunnable decoder (not to its bytes) gets a row here, written in
-- the same transaction as its attachment, and the thumbnail worker makes the
-- thumbnail later (services/attachmentThumbnailJobService.ts). Only written
-- with SLOCK_ATTACHMENT_THUMBNAIL_RETRY=1 (off by default); older server code
-- never names the table, so rolling the code back leaves it unused.
-- Reverse: DROP TABLE "attachment_thumbnail_jobs";
-- Locks: the foreign key takes SHARE ROW EXCLUSIVE on attachment_objects for
-- the instant (blocks writes, not reads); give up after 2 s rather than queue
-- uploads behind a long transaction.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "attachment_thumbnail_jobs" (
	"object_id" uuid PRIMARY KEY NOT NULL,
	"attachment_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"uploader_type" text NOT NULL,
	"uploader_id" text NOT NULL,
	"storage_key" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attachment_thumbnail_jobs_state" CHECK ("attachment_thumbnail_jobs"."state" IN ('pending', 'done', 'failed', 'skipped')),
	CONSTRAINT "attachment_thumbnail_jobs_uploader_type" CHECK ("attachment_thumbnail_jobs"."uploader_type" IN ('user', 'agent', 'external_projection')),
	CONSTRAINT "attachment_thumbnail_jobs_attempts_nonnegative" CHECK ("attachment_thumbnail_jobs"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "attachment_thumbnail_jobs" ADD CONSTRAINT "attachment_thumbnail_jobs_object_id_attachment_objects_id_fk" FOREIGN KEY ("object_id") REFERENCES "public"."attachment_objects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_attachment_thumbnail_jobs_pending" ON "attachment_thumbnail_jobs" USING btree ("lease_expires_at","created_at") WHERE "attachment_thumbnail_jobs"."state" = 'pending';