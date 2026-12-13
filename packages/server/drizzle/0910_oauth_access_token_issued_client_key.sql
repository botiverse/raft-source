-- The client id an App presented when its access token was issued (RFC 084 §4,
-- #proj-apps:#161): userinfo answers it as `client_id`, so an App that renamed
-- its id sees for each token the id the token (and its ID token `aud`) was
-- issued under. Written at issue by the server-mode and account-mode
-- exchanges; read with a fallback to the App's current id, so rows from before
-- (NULL) answer as they did. No backfill: those tokens expire within their TTL.
-- One nullable column with no default, no foreign key and no index: metadata
-- only, no rewrite, no scan. Older server code never names it, so rolling back
-- leaves it unused.
-- Reverse: ALTER TABLE "oauth_access_tokens" DROP COLUMN "issued_client_key";
-- The column takes an ACCESS EXCLUSIVE lock on `oauth_access_tokens` (read on
-- every App call) for an instant: give up after 2 s rather than queue token
-- lookups behind a long transaction.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "oauth_access_tokens" ADD COLUMN "issued_client_key" text;
