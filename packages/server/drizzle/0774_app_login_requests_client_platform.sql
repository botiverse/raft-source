-- The native app that started an app login (`ios`, `android`, `harmonyos`),
-- from the start request's X-Raft-Client-Platform header, so a sign-up made on
-- the login page is counted for the app (`account_created.platform`) instead of
-- `mobile_web`. Nullable, no default: adding it rewrites nothing, every
-- existing row stays null, and a server from before this column keeps
-- inserting rows without it.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "app_login_requests" ADD COLUMN "client_platform" text;
