-- PG source preparation, not RisingWave DDL or a server migration.
-- Existing authorized operator only, after target/role/publication review.
-- psql -X -v ON_ERROR_STOP=1 -v publication=... \
--   -v original_columns='<list saved in 10's receipt>' -f <this file>
-- One reviewed change per invocation; save pre/post catalog receipts.
--
-- #raft-architecture:#76: reverse of 10-publish-messages-unread-kind.sql.
-- Re-adds messages to the publication with exactly the column list it had
-- before 10 ran, i.e. without counts_unread, agent_only and quiet_for_people.
--
-- original_columns: the comma-separated column list 10's NOTICE printed
-- ("messages in <pub> before: N columns {a,b,...}"), copied from the receipt.
-- Surrounding braces and spaces are accepted; it is not read from the catalog.
--
-- The block stops and changes nothing unless: messages is in the publication
-- with a column list and no row filter, and its current list is exactly
-- original_columns followed by counts_unread, agent_only, quiet_for_people,
-- in that order (pg_publication_tables lists columns in attnum order; the
-- three are newer than the columns published before 10). Any other list means
-- someone changed it since 10: reconcile by hand, do not force it.
--
-- When: only once the RW 081 arms (01 onward) no longer read the three
-- columns, or the owner accepts that they read NULL for rows changed after
-- this commits. What a given RisingWave version does when a declared column
-- stops being published is not established here: check it on staging first.
-- The 09 grant is left in place (revoking it is a separate reviewed change).
--
-- Like 10, messages is dropped and re-added in ONE transaction, so no other
-- session and no decoded change sees the publication without messages.
-- After it commits: preflight.sql again (the original list, no three), and
-- the tier's EXPECTED_PUBLICATION_MANIFESTS entry in recreate-rw-cdc-role.ts
-- goes back to the list without the three in the same change.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SELECT set_config('rw_prepare.publication', :'publication', true);
SELECT set_config('rw_prepare.original_columns', :'original_columns', true);
DO $$
DECLARE
  pub text := current_setting('rw_prepare.publication');
  raw text := btrim(current_setting('rw_prepare.original_columns'), ' {}');
  original name[];
  added name[] := ARRAY['counts_unread', 'agent_only', 'quiet_for_people']::name[];
  cols name[];
  has_filter boolean;
BEGIN
  IF raw = '' THEN RAISE EXCEPTION 'original_columns is empty'; END IF;
  SELECT array_agg(btrim(c)::name ORDER BY ord)
    INTO original
  FROM unnest(string_to_array(raw, ',')) WITH ORDINALITY AS t(c, ord);
  IF EXISTS (SELECT 1 FROM unnest(original) AS c WHERE c = '' OR c ~ '["\s]') THEN
    RAISE EXCEPTION 'original_columns has an empty or quoted entry: %', original;
  END IF;
  IF original && added THEN
    RAISE EXCEPTION 'original_columns already holds some of the three columns: %', original;
  END IF;

  SELECT pt.attnames, pt.rowfilter IS NOT NULL
    INTO cols, has_filter
  FROM pg_publication_tables pt
  WHERE pt.pubname = pub AND pt.schemaname = 'public' AND pt.tablename = 'messages';
  IF NOT FOUND THEN RAISE EXCEPTION 'messages is not in publication %', pub; END IF;
  IF has_filter THEN RAISE EXCEPTION 'messages has a row filter in %: review first', pub; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_publication_rel pr JOIN pg_publication p ON p.oid = pr.prpubid
    WHERE p.pubname = pub AND pr.prrelid = 'public.messages'::regclass AND pr.prattrs IS NULL
  ) THEN RAISE EXCEPTION 'messages is published without a column list in %: review first', pub; END IF;
  IF cols IS DISTINCT FROM original || added THEN
    RAISE EXCEPTION 'messages in % is not original_columns plus the three: current % (% columns), expected %',
      pub, cols, cardinality(cols), original || added;
  END IF;

  RAISE NOTICE 'messages in % before: % columns %', pub, cardinality(cols), cols;
  EXECUTE format('ALTER PUBLICATION %I DROP TABLE public.messages', pub);
  EXECUTE format('ALTER PUBLICATION %I ADD TABLE public.messages (%s)', pub,
    (SELECT string_agg(quote_ident(c), ', ' ORDER BY ord) FROM unnest(original) WITH ORDINALITY AS t(c, ord)));
  RAISE NOTICE 'messages in % after: % columns %', pub, cardinality(original), original;
END $$;
COMMIT;
