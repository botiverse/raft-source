-- App profile fields people read on an App's detail page (App detail v6):
-- privacy_policy_url (https), support_url (https or one mailto: address) and
-- examples, up to 3 one-line example requests of at most 80 characters.
-- Developer-declared, not prompt text: written as saved (like homepage_url),
-- validated by the shared appProfile.ts on every write path; these CHECKs are
-- the DB-level backstop.
--
-- Lock budget: oauth_clients is small (hundreds of rows) and not a hot table.
-- The nullable columns and the constant default add no rewrite (catalog-only
-- on PostgreSQL 11+). The three CHECKs are added NOT VALID and stay so, as in
-- the agent_token_type migration: the columns are new here and every existing
-- row holds NULL URLs and an empty example list, which pass, so there is no old
-- data to validate; every write from now on is checked. No separate VALIDATE.
-- The ACCESS EXCLUSIVE lock is brief, bounded by lock_timeout = '5s'.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN "privacy_policy_url" text;--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN "support_url" text;--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN "examples" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_privacy_policy_url_valid" CHECK ("oauth_clients"."privacy_policy_url" IS NULL OR (length("oauth_clients"."privacy_policy_url") <= 2000 AND "oauth_clients"."privacy_policy_url" ~ '^https://[^/?#@]' AND "oauth_clients"."privacy_policy_url" !~ '[\x00-\x20\x7F-\x9F]')) NOT VALID;--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_support_url_valid" CHECK ("oauth_clients"."support_url" IS NULL OR (length("oauth_clients"."support_url") <= 2000 AND "oauth_clients"."support_url" ~ '^(https://[^/?#@]|mailto:[^?]+@[^?]+$)' AND "oauth_clients"."support_url" !~ '[\x00-\x20\x7F-\x9F]')) NOT VALID;--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_examples_valid" CHECK (cardinality("oauth_clients"."examples") <= 3 AND coalesce(array_ndims("oauth_clients"."examples"), 1) = 1 AND array_position("oauth_clients"."examples", NULL) IS NULL AND array_to_string("oauth_clients"."examples", '') !~ '[\x00-\x1F\x7F-\x9F]' AND (cardinality("oauth_clients"."examples") = 0 OR (chr(31) || array_to_string("oauth_clients"."examples", chr(31)) || chr(31)) !~ '\x1F(\x1F|[^\x1F]{81})')) NOT VALID;