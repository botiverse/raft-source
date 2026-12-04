-- One-time backfill for `session_families.issued_client_platform` added in 0833
-- (#proj-desktop:#54): marks currently live `full` sessions whose display
-- `client_platform` is already `desktop_app` so existing Raft Desktop users do
-- not need to sign out and back in to receive 24h access tokens.
--
-- Leaves mobile (`ios`/`android`/`harmonyos`), web (`browser`/`pwa`), `device`
-- sessions, revoked/retired families, and NULL rows untouched (all stay NULL
-- and remain pinned to 15m). Idempotent: re-running updates 0 rows.
--
-- Locks: runs in its own migration transaction after 0833 commits, taking only
-- ROW EXCLUSIVE on `session_families` (never blocks authenticated SELECT reads).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
UPDATE "session_families"
SET "issued_client_platform" = 'desktop_app'
WHERE "scope" = 'full'
  AND "revoked_at" IS NULL
  AND "retired_at" IS NULL
  AND "client_platform" = 'desktop_app'
  AND "issued_client_platform" IS NULL;
