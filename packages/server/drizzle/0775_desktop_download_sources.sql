-- A download link's campaign values under a short fixed token, for Raft
-- Desktop on macOS: the dmg's file name carries the token and the app looks
-- the values up (services/desktopDownloadSources.ts). One row per combination
-- of campaign values, nothing about a person or a request. New table only:
-- nothing existing changes.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "desktop_download_sources" (
	"token" text PRIMARY KEY NOT NULL,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"referrer_domain" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
