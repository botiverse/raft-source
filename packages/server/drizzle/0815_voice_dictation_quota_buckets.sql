-- Composer voice dictation (#raft-feature-flag:#24): per-(server, user, UTC day)
-- permit quota buckets. One new empty table: foreign keys take SHARE ROW
-- EXCLUSIVE on servers and users for an instant; nothing else is touched.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "voice_dictation_quota_buckets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"bucket_date" text NOT NULL,
	"permit_count" integer DEFAULT 0 NOT NULL,
	"metered_seconds" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "voice_dictation_quota_buckets" ADD CONSTRAINT "voice_dictation_quota_buckets_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_dictation_quota_buckets" ADD CONSTRAINT "voice_dictation_quota_buckets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_voice_dictation_quota_bucket" ON "voice_dictation_quota_buckets" USING btree ("server_id","user_id","bucket_date");--> statement-breakpoint
CREATE INDEX "idx_voice_dictation_quota_server_date" ON "voice_dictation_quota_buckets" USING btree ("server_id","bucket_date");--> statement-breakpoint
CREATE INDEX "idx_voice_dictation_quota_user" ON "voice_dictation_quota_buckets" USING btree ("user_id");