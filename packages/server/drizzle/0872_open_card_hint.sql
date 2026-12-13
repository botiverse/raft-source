-- Open-card hint (flag open_card_hint_v0, services/openCardHint.ts). While an
-- agent's question card is open and the person it asks writes in the card's
-- conversation or its thread, the delivery of that message to the agent
-- carries one line about the card, once per card.
--
-- action_cards.open_card_hint_at is when that line was attached (NULL: not
-- yet). Nullable, no default: catalog only. It is set by one guarded UPDATE
-- (open_card_hint_at IS NULL), which is what makes the line once per card.
--
-- idx_action_cards_open_question_unhinted holds only the open question cards
-- not hinted yet, keyed by the person asked and then the asking agent. The
-- send path probes it by the sender, so a message from a person nobody has
-- such a card for ends at one empty probe; a hinted, answered, withdrawn,
-- closed or expired card leaves the index.
--
-- Like 0779: the index is built here only on a tiny table (tests, dev), by
-- physical size. On a larger one the migration only notes it, and
-- db:migrate:deploy then runs
--   pnpm --filter @botiverse/raft-server db:create-device-session-key-indexes
-- (CREATE INDEX CONCURRENTLY IF NOT EXISTS, then indisvalid/indisready;
-- scripts/device-session-key-indexes.ts) before the post-migration index guard
-- (src/db/postMigrationIndexes.ts). The flag is off until then; with it off
-- nothing reads the column or the index.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
ALTER TABLE "action_cards" ADD COLUMN IF NOT EXISTS "open_card_hint_at" timestamp with time zone;--> statement-breakpoint
DO $$
BEGIN
  IF pg_relation_size('public.action_cards'::regclass) <= 1048576 THEN
    CREATE INDEX IF NOT EXISTS "idx_action_cards_open_question_unhinted" ON "action_cards" USING btree (((payload -> 'addressee') ->> 'userId'), "requester_agent_id") WHERE state = 'prepared' AND action_type = 'question:ask' AND open_card_hint_at IS NULL;
  ELSE
    RAISE NOTICE 'action_cards is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_action_cards_open_question_unhinted';
  END IF;
END
$$;--> statement-breakpoint
-- The flag: server-scoped, default off, no rules; FFA turns it on per server.
INSERT INTO "feature_flags" (
	"key",
	"description",
	"enabled",
	"kill_switch",
	"randomization_unit",
	"default_enabled",
	"default_variant",
	"salt"
) VALUES (
	'open_card_hint_v0',
	'While an agent''s question card is open, the delivery of a message the asked person writes in the card''s conversation or thread tells the agent the card is still open and how to withdraw it as handled by that message, once per card',
	true,
	false,
	'server',
	false,
	NULL,
	'open_card_hint_v0'
) ON CONFLICT ("key") DO NOTHING;
