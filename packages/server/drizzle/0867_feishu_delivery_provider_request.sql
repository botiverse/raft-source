-- Feishu bridge F5a (design "飞书 bridge MVP" 5.4, 5.6; #botiverse-raft-IM-bridge:#73):
-- the request shapes a Feishu send attempt may have sent, written to the
-- attempt row before each HTTP request (the first shape in the attempt-start
-- transaction, a fallback shape in its own commit before its request), so a
-- later reconciliation resends only that exact shape. Metadata from an
-- explicit field list: endpoint, target ids, uuid, msg_type, the content's
-- sha256 and the open_ids written as @. Never a token, a secret or the
-- message body (the body is rebuilt from the frozen snapshot). Slack attempts
-- and every existing row stay null.
--
-- Locks: ADD COLUMN without a default is catalog-only; it takes ACCESS
-- EXCLUSIVE on external_delivery_attempts until commit. 2s lock wait, then the
-- deploy retries.
-- Rolling deploy: an older replica never reads or writes the column (it has
-- no Feishu outbound at all).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "external_delivery_attempts" ADD COLUMN "provider_request" jsonb;
