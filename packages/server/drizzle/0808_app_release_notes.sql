-- App release notes (#proj-apps:#111, docs/raft-app/release-notes.md), behind
-- app_release_notes_v0: a short note an App's developers write per update.
-- Content (client_id, title, body) is never updated: a change is a withdraw
-- and a new note. state: `internal` (a server_local App's note, read on the
-- App's own Server only, never promoted when the App is shared later),
-- `pending_review` (an App installable elsewhere) → `approved` / `rejected`
-- by App Admin (its definer function is a later migration), `withdrawn`. All
-- five are allowed now so the review needs no CHECK change.
--
-- Actor columns (created_by_*, reviewed_by_*, withdrawn_by_*) carry no
-- foreign key, as oauth_app_permission_revisions' created_by_id: they outlive
-- the person or agent and hold no lock on users or agents. The CHECKs are the
-- write paths' limits (shared appReleaseNotes.ts): a title of 1-40 characters
-- on one line, a body of 1-2000 with tabs and line feeds only, a reviewed
-- note names its reviewer, a rejected one its reason (1-500), and a note is
-- withdrawn exactly when withdrawn_at is set. Indexes: a client's notes
-- newest first (lists, the pending count, the hourly write count), and the
-- review queue (pending_review by age). App Admin's role (app_admin_operator)
-- gets no privilege on the table (appAdminPrivileges.ts lists none).
--
-- A new, empty table: no backfill, not in RisingWave's CDC publication. Its
-- foreign key takes SHARE ROW EXCLUSIVE on oauth_clients (not hot; writes
-- wait, reads don't) for an instant; wait at most 2 s for it, and a timeout
-- fails the migration, which is safe to re-run. Rollback: the previous
-- release never reads the table; drop it freely.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "app_release_notes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"client_id" uuid NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"state" text NOT NULL,
	"reject_reason" text,
	"created_by_type" text NOT NULL,
	"created_by_id" uuid,
	"reviewed_by_type" text,
	"reviewed_by_id" uuid,
	"reviewed_at" timestamp with time zone,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_by_type" text,
	"withdrawn_by_id" uuid,
	"withdraw_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_release_notes_state_valid" CHECK ("app_release_notes"."state" IN ('internal', 'pending_review', 'approved', 'rejected', 'withdrawn')),
	CONSTRAINT "app_release_notes_created_by_valid" CHECK ("app_release_notes"."created_by_type" IN ('human', 'agent', 'system') AND ("app_release_notes"."created_by_type" = 'system' OR "app_release_notes"."created_by_id" IS NOT NULL)),
	CONSTRAINT "app_release_notes_reviewed_by_valid" CHECK ("app_release_notes"."reviewed_by_type" IS NULL OR "app_release_notes"."reviewed_by_type" IN ('human', 'agent', 'system')),
	CONSTRAINT "app_release_notes_withdrawn_by_valid" CHECK ("app_release_notes"."withdrawn_by_type" IS NULL OR "app_release_notes"."withdrawn_by_type" IN ('human', 'agent', 'system')),
	CONSTRAINT "app_release_notes_title_valid" CHECK (char_length("app_release_notes"."title") BETWEEN 1 AND 40 AND "app_release_notes"."title" !~ '[\x00-\x1F\x7F-\x9F]'),
	CONSTRAINT "app_release_notes_body_valid" CHECK (char_length("app_release_notes"."body") BETWEEN 1 AND 2000 AND "app_release_notes"."body" !~ '[\x00-\x08\x0B-\x1F\x7F-\x9F]'),
	CONSTRAINT "app_release_notes_reviewed_valid" CHECK ("app_release_notes"."state" NOT IN ('approved', 'rejected') OR ("app_release_notes"."reviewed_by_type" IS NOT NULL AND "app_release_notes"."reviewed_by_id" IS NOT NULL AND "app_release_notes"."reviewed_at" IS NOT NULL)),
	CONSTRAINT "app_release_notes_reject_reason_valid" CHECK (("app_release_notes"."state" <> 'rejected' OR "app_release_notes"."reject_reason" IS NOT NULL) AND ("app_release_notes"."reject_reason" IS NULL OR char_length("app_release_notes"."reject_reason") BETWEEN 1 AND 500)),
	CONSTRAINT "app_release_notes_withdrawn_valid" CHECK (("app_release_notes"."state" = 'withdrawn') = ("app_release_notes"."withdrawn_at" IS NOT NULL) AND ("app_release_notes"."withdraw_reason" IS NULL OR char_length("app_release_notes"."withdraw_reason") BETWEEN 1 AND 500))
);
--> statement-breakpoint
ALTER TABLE "app_release_notes" ADD CONSTRAINT "app_release_notes_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_app_release_notes_client_created" ON "app_release_notes" USING btree ("client_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_app_release_notes_pending_review" ON "app_release_notes" USING btree ("created_at") WHERE state = 'pending_review';