-- An App's link-preview registration may name more origins beside `origin`
-- (#proj-apps:#159): each proven with it, its links previewed too. The
-- defaults are what an older replica writes during the deploy: none, and no
-- failed proof to name. No index: one row per App.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "oauth_app_link_previews" ADD COLUMN "additional_origins" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_app_link_previews" ADD COLUMN "proof_failed_origin" text;
