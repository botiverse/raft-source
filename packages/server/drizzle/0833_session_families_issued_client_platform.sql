-- Immutable client platform recorded once when a session family is created
-- (`sessionService.createSession`), never updated on refresh (#proj-desktop:#54).
-- Kept separate from display-only `client_platform` so extended access-token
-- TTL (`full_session_access_token_ttl_v0`) applies strictly to `desktop_app`
-- full sessions and cannot be triggered by a mobile/web session sending a
-- spoofed `X-Raft-Client-Platform: desktop_app` header on refresh.
--
-- Publication check: verified 2026-11-28 against pg_publication_tables on both
-- staging (Tenny) and production (AndyLok & Tenny) — neither `session_families`
-- nor `sessions` is in `slock_rw_publication` (`puballtables = false`).
--
-- Additive: one nullable column, no default (metadata-only, no table rewrite).
-- The serving and rollback images neither name nor write it; any session they
-- create meanwhile keeps NULL (fail closed to 15m).
--
-- Locks: ADD COLUMN takes ACCESS EXCLUSIVE on `session_families` for the
-- catalog change only (<1 ms). The backfill runs in 0834 in its own
-- transaction so ACCESS EXCLUSIVE is never held across an UPDATE scan.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "session_families" ADD COLUMN "issued_client_platform" text;--> statement-breakpoint
COMMENT ON COLUMN "session_families"."issued_client_platform" IS 'Immutable sign-in client platform recorded once in sessionService.createSession (never updated on refresh). Scopes full_session_access_token_ttl_v0 to desktop_app sessions; NULL and non-desktop values stay pinned to 15m. Never read by resource authorization decisions.';
