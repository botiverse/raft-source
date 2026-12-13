-- psql -X -v ON_ERROR_STOP=1 -f create-ahead.sql "$DIRECT_DATABASE_URL"
-- Run daily. One short transaction per missing week. Supports either parent name.
\set ON_ERROR_STOP on
SET timezone = 'UTC';
SET lock_timeout = '2s';
SELECT oid::regclass AS parent FROM pg_class
WHERE oid IN (to_regclass('public.agent_activity_events_weekly'), to_regclass('public.agent_activity_events'))
AND relkind = 'p' \gset
SELECT format('CREATE TABLE public.%I PARTITION OF %s FOR VALUES FROM (%L) TO (%L)',
              name, :'parent'::regclass, start_day::timestamptz, (start_day + 7)::timestamptz)
FROM (
  SELECT d::date AS start_day, 'aae_week_' || to_char(d, 'IYYY_"w"IW') AS name
  FROM generate_series(date_trunc('week', now()), date_trunc('week', now()) + interval '4 weeks', interval '7 days') d
) weeks
WHERE NOT EXISTS (
  SELECT FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
  WHERE i.inhparent = :'parent'::regclass AND c.relname = weeks.name
    AND pg_get_expr(c.relpartbound, c.oid) = format('FOR VALUES FROM (%L) TO (%L)', start_day::timestamptz, (start_day+7)::timestamptz)
)
\gexec
