-- An App's one-line summary, the line its cards show (v33 Listing's "One-line
-- description"; #wg-apps-ux:#47). Developer-declared profile, not prompt text:
-- written as saved (like privacy_policy_url), validated by the shared
-- appProfile.ts on every write path; this CHECK is the DB-level backstop.
--
-- Lock budget: oauth_clients is small (hundreds of rows) and not a hot table.
-- The nullable column adds no rewrite (catalog-only on PostgreSQL 11+). The
-- CHECK is added NOT VALID and stays so, as in 0800: the column is new here and
-- every existing row holds NULL, which passes, so there is no old data to
-- validate; every write from now on is checked. No separate VALIDATE. The
-- ACCESS EXCLUSIVE lock is brief, bounded by lock_timeout = '5s'.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_summary_valid" CHECK ("oauth_clients"."summary" IS NULL OR (length("oauth_clients"."summary") <= 120 AND "oauth_clients"."summary" !~ '[\x00-\x1F\x7F-\x9F]')) NOT VALID;
