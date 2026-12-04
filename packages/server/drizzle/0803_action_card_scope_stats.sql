-- migration: transaction_timeout=10min
-- Planner statistics for the conversion freeze's card lookup (#wg-rbac:#100).
-- actionCardScopeRows runs on every online conversion start, inside the
-- transaction that holds the channel's conversion lock. Production: the
-- freeze_action_cards step took 225-260 ms whether the channel had 0 or 3
-- cards. On the production replica the lookup for a channel with one card read
-- 14.9k buffers in 64 ms (plus 25 ms planning): two full scans of action_cards
-- (34k rows) and a parallel one, although 0779 built an index for each branch.
--
-- 1. "open cards whose root is not known" (state = 'prepared' AND
--    root_channel_id IS NULL): 6 rows, estimated 5,327. The planner multiplies
--    state = 'prepared' (23%) by root IS NULL (69%, almost all executed cards)
--    as if independent, so it scans the table instead of
--    idx_action_cards_prepared_unknown_root. A multi-column MCV list over
--    (state, root_channel_id) gives it the joint frequency of ('prepared',
--    NULL); an MCV over the expression (root_channel_id IS NULL) would not be
--    matched to an IS NULL clause.
-- 2. "card messages naming this channel": idx_messages_action_named_channel
--    has no statistics for its expression (messages has not been analyzed
--    since 0779 built it), so a lookup is estimated at 115,579 rows (the
--    default 0.5%) instead of ~0 and the planner walks every open
--    channel:add_member card instead. On the replica the index lookup itself
--    reads 2 pages. Expression statistics are gathered only by a whole-table
--    ANALYZE (not a column list).
--
-- The analyzes run only on tables past 1 MB (production), like 0779's index
-- builds: on a tiny table (tests, dev) there is nothing to plan around, and an
-- analyzed template table loses the integration tests' 10-page fresh-table
-- allowance (src/test/integration/reuseProbe.ts), so a case that writes
-- messages could no longer reuse its database. The statistics object is
-- created everywhere; autovacuum fills it in on its own schedule.
--
-- The messages analyze (point 2) is NOT run here: on staging (a copy of
-- production data) ANALYZE messages took over 300 s and failed the deploy
-- (runs 45575652599, 45578591028). It runs separately, off-peak, with its own
-- approval in production (Ray, #triage:f3dcff36).
--
-- CREATE STATISTICS only adds catalog metadata. ANALYZE samples a fixed number
-- of rows (30k at the default target), not the whole table: messages is 25 GB,
-- so its analyze reads up to ~30k pages. Both take SHARE UPDATE EXCLUSIVE,
-- which blocks neither reads nor writes. Reverse: DROP STATISTICS; the
-- messages statistics are what autovacuum would collect anyway.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '300s';--> statement-breakpoint
CREATE STATISTICS IF NOT EXISTS "action_cards_state_root_stats" (mcv) ON "state", "root_channel_id" FROM "action_cards";--> statement-breakpoint
DO $$
BEGIN
  IF pg_relation_size('public.action_cards'::regclass) > 1048576 THEN
    ANALYZE "action_cards";
  END IF;
END
$$;
