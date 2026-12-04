-- Where in a Slack-bridged message's body the bridge wrote a Slack member
-- picked in Slack (`<@U…>` written as `+slack:<name>`), so the web shows that
-- member's chip at that place, and only there. Set by the inbound Slack bridge
-- only, together with `handle_at_send_time` = the exact label written there;
-- NULL on every other row (Raft-authored mentions of a Slack member keep their
-- `@handle` facts and behaviour). Offsets are JS string indices into the
-- stored `messages.content`: UTF-16 code units, start inclusive, end
-- exclusive (see the column comments).
--
-- Additive: two nullable columns, no default (no rewrite), no backfill. The
-- serving and rollback images neither name nor write them; their facts keep
-- NULL spans and read as before.
--
-- The CHECK is added NOT VALID: every existing row has NULL in both new
-- columns, which the CHECK allows, so there is nothing to validate, and NOT
-- VALID skips the full-table scan under the lock. New and updated rows are
-- checked from this migration on.
--
-- Locks: ADD COLUMN and ADD CONSTRAINT take ACCESS EXCLUSIVE on
-- external_mention_facts (read by message history reads) until this
-- transaction commits; the transaction only changes the catalog (no scan, no
-- rewrite).
-- The column comments run under that same lock. No other table is locked.
-- Wait at most 2 s for the lock (the deploy retries).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "external_mention_facts" ADD COLUMN "span_start" integer;--> statement-breakpoint
ALTER TABLE "external_mention_facts" ADD COLUMN "span_end" integer;--> statement-breakpoint
ALTER TABLE "external_mention_facts" ADD CONSTRAINT "external_mention_fact_span_valid" CHECK (("external_mention_facts"."span_start" IS NULL AND "external_mention_facts"."span_end" IS NULL)
      OR ("external_mention_facts"."span_start" >= 0 AND "external_mention_facts"."span_end" > "external_mention_facts"."span_start")) NOT VALID;--> statement-breakpoint
COMMENT ON COLUMN "external_mention_facts"."span_start" IS 'Inbound Slack bridge only: start of the label the bridge wrote for this picked Slack member in the stored messages.content, as a JS string index (UTF-16 code units, inclusive). handle_at_send_time is that exact label. NULL on every other fact.';--> statement-breakpoint
COMMENT ON COLUMN "external_mention_facts"."span_end" IS 'Inbound Slack bridge only: end of that label in the stored messages.content, as a JS string index (UTF-16 code units, exclusive). Set exactly when span_start is.';
