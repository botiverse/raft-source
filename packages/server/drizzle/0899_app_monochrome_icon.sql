-- migration: transaction_timeout=5s
-- An App's optional monochrome rail icon (#proj-apps:#152): white plus the
-- uploaded image's alpha, a 96x96 WebP stored under integration-logos/<id>/
-- beside the logo and served by /api/integration-logos. The URL is what
-- clients read (monochromeIconUrl); the storage key is the server's, to serve
-- and delete the object. Ordinary Apps only (oauth_clients).
--
-- Nullable, no default, no index, no constraint: catalog-only (ACCESS
-- EXCLUSIVE on oauth_clients for the instant of the ALTER, no rewrite, no
-- scan). No backfill: every App starts without one. Older servers neither
-- read nor write the columns.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN "monochrome_icon_url" text;--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN "monochrome_icon_storage_key" text;
