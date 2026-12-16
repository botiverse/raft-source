-- PG source preparation, not RisingWave DDL or a server migration.
-- Existing authorized operator only, after target/role/publication review.
-- psql -X -v ON_ERROR_STOP=1 -v cdc_role=... -v publication=... -f <this file>
-- One reviewed change per invocation; save pre/post catalog receipts.
--
-- #raft-architecture:#76: widen messages' published column list by exactly
-- counts_unread, agent_only and quiet_for_people. Unlike 05-08 the table is
-- already published (with a column list) and its CDC table is live, so this
-- is the reviewed exception to "do not widen an existing entry" there.
--
-- The current column list differs by tier (prod 12-10: 21 columns, no
-- search_text/random_id, on both slock_rw_publication and
-- slock_selfhosted_rw_publication; staging: 23), so it is read from the
-- catalog and re-added with exactly the three new columns: nothing else is
-- added or dropped. The block stops if messages is not in the publication,
-- has a row filter, has no column list, or already carries any of the three.
-- Postgres has no per-table "add columns" form and SET TABLE would replace
-- every table of the publication, so messages is dropped and re-added in ONE
-- transaction: no other session, and no decoded change, sees the publication
-- without messages. The slot and RisingWave's source are untouched; columns
-- the RW table does not declare yet are ignored until step 01 adds them.
-- Rehearse on staging first and confirm the source keeps streaming (CDC lag
-- back under 1 s, a fresh messages row arrives) before production. On staging
-- (2026-12-10) the first messages event after the change took 2.8 s, the
-- second 0.15 s: expect one slow first event and judge lag on later rows.
-- Run once per publication that carries messages.
--
-- Receipt: the block RAISEs a NOTICE with messages' column list before the
-- change ("messages in <pub> before: N columns {...}"). Save that list in the
-- receipt, verbatim: it is the original_columns input of the reverse step
-- 10r-unpublish-messages-unread-kind.sql, which refuses to run without it.
--
-- After it commits: preflight.sql again (the old columns plus the three,
-- published and readable), then RW step 01. That tier's
-- EXPECTED_PUBLICATION_MANIFESTS entry in recreate-rw-cdc-role.ts must carry
-- the three columns, or that script's validation stops on the drift: staging's
-- does (it ran 10 on 2026-12-10); production's gains them in the same change
-- as production's step 10 in the 081 window.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SELECT set_config('rw_prepare.publication', :'publication', true);
DO $$
DECLARE
  pub text := current_setting('rw_prepare.publication');
  cols name[];
  has_filter boolean;
BEGIN
  SELECT pt.attnames, pt.rowfilter IS NOT NULL
    INTO cols, has_filter
  FROM pg_publication_tables pt
  WHERE pt.pubname = pub AND pt.schemaname = 'public' AND pt.tablename = 'messages';
  IF NOT FOUND THEN RAISE EXCEPTION 'messages is not in publication %', pub; END IF;
  IF has_filter THEN RAISE EXCEPTION 'messages has a row filter in %: review first', pub; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_publication_rel pr JOIN pg_publication p ON p.oid = pr.prpubid
    WHERE p.pubname = pub AND pr.prrelid = 'public.messages'::regclass AND pr.prattrs IS NULL
  ) THEN RAISE EXCEPTION 'messages is published without a column list in %: nothing to add', pub; END IF;
  IF cols && ARRAY['counts_unread', 'agent_only', 'quiet_for_people']::name[] THEN
    RAISE EXCEPTION 'messages in % already carries some of the three columns: %', pub, cols;
  END IF;
  RAISE NOTICE 'messages in % before: % columns %', pub, cardinality(cols), cols;
  EXECUTE format('ALTER PUBLICATION %I DROP TABLE public.messages', pub);
  EXECUTE format('ALTER PUBLICATION %I ADD TABLE public.messages (%s)', pub,
    (SELECT string_agg(quote_ident(c), ', ') FROM unnest(cols || ARRAY['counts_unread', 'agent_only', 'quiet_for_people']::name[]) AS c));
END $$;
COMMIT;
