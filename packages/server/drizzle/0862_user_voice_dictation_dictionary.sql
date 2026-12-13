-- Composer voice dictation personal dictionary (#wg-live:#47): per-user
-- dictionary settings and vocabulary terms. Two new empty tables (100%
-- expand-only): foreign keys take SHARE ROW EXCLUSIVE on users for an instant;
-- nothing else is touched.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "user_voice_dictation_settings" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"auto_learn_enabled" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_voice_dictation_terms" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"term" text NOT NULL,
	"normalized_term" text NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_voice_dictation_terms_source_check" CHECK ("user_voice_dictation_terms"."source" IN ('manual', 'learned')),
	CONSTRAINT "user_voice_dictation_terms_term_len_check" CHECK (char_length("user_voice_dictation_terms"."term") BETWEEN 1 AND 60),
	CONSTRAINT "user_voice_dictation_terms_norm_len_check" CHECK (char_length("user_voice_dictation_terms"."normalized_term") BETWEEN 1 AND 60)
);
--> statement-breakpoint
ALTER TABLE "user_voice_dictation_settings" ADD CONSTRAINT "user_voice_dictation_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_voice_dictation_terms" ADD CONSTRAINT "user_voice_dictation_terms_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_user_voice_dictation_terms_user_normalized" ON "user_voice_dictation_terms" USING btree ("user_id","normalized_term");--> statement-breakpoint
CREATE INDEX "idx_user_voice_dictation_terms_user_updated" ON "user_voice_dictation_terms" USING btree ("user_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);