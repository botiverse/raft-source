-- migration: transaction_timeout=5s
-- The one-time Terms of Service suspension email's record (#triage:#814,
-- scripts/notify-tos-suspension.ts): one row per person, claimed before the
-- send, so a rerun never mails anyone twice. A new, empty table: no backfill,
-- no scan. The foreign key takes a brief SHARE ROW EXCLUSIVE lock on users
-- (no validation scan on an empty table); lock_timeout keeps it short. Older
-- servers neither read nor write it.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "account_suspension_emails" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"retired_reason" text NOT NULL,
	"run_id" text NOT NULL,
	"approval_reference" text NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"provider_email_id" text
);
--> statement-breakpoint
ALTER TABLE "account_suspension_emails" ADD CONSTRAINT "account_suspension_emails_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;