-- Desktop app MCP sign-in (#proj-desktop:#63; design "Managed MCP OAuth：桌面版系统浏览器 +
-- 本机完成" v3.1): what a sign-in finished by the desktop app keeps on its attempt row. The app's
-- PKCE challenge, its loopback URL (built by the server from a port), the starting session family,
-- the launch token's hash, the encrypted authorization URL (cleared when the attempt leaves
-- pending), and after the callback the completion code's hash, the provider's code and state
-- (encrypted; cleared on every exit) and the end of the completion window. New statuses
-- `awaiting_app` and `completing` need no DDL (status is text without a CHECK). No index: the
-- launch lookup is bounded by the existing expires_at index (pending and unexpired only); the
-- rest go by id or state_hash. Browser sign-ins and every existing row stay null.
--
-- Locks: ADD COLUMN without a default is catalog-only; it takes ACCESS EXCLUSIVE on
-- managed_mcp_oauth_attempts until commit. 2s lock wait, then the deploy retries.
-- Rolling deploy: an older replica never reads or writes these columns, and only writes app
-- attempts once the flag mcp_desktop_app_completion is on (after the rollout).
-- Release-QA: managed_mcp_oauth_attempts is purged from the seed (release-qa-neon-mask-policy.mjs),
-- so the new columns are never exported.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "managed_mcp_oauth_attempts" ADD COLUMN "app_code_challenge" text;--> statement-breakpoint
ALTER TABLE "managed_mcp_oauth_attempts" ADD COLUMN "app_loopback_url" text;--> statement-breakpoint
ALTER TABLE "managed_mcp_oauth_attempts" ADD COLUMN "start_session_family_id" uuid;--> statement-breakpoint
ALTER TABLE "managed_mcp_oauth_attempts" ADD COLUMN "launch_token_hash" text;--> statement-breakpoint
ALTER TABLE "managed_mcp_oauth_attempts" ADD COLUMN "authorization_url_enc" text;--> statement-breakpoint
ALTER TABLE "managed_mcp_oauth_attempts" ADD COLUMN "completion_code_hash" text;--> statement-breakpoint
ALTER TABLE "managed_mcp_oauth_attempts" ADD COLUMN "held_provider_code" text;--> statement-breakpoint
ALTER TABLE "managed_mcp_oauth_attempts" ADD COLUMN "completion_expires_at" timestamp with time zone;
