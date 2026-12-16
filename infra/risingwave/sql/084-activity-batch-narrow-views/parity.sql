-- Read-only parity verification for 084-activity-batch-narrow-views (#411).
-- Replace the sample user_id array with non-empty active users (requiring
-- old_rows > 0 on both checks so 0 == 0 never passes vacuously).

-- 1. rw_user_server_read_seq_v1 vs inline cursor + channel join
WITH sample_users AS (
  SELECT UNNEST(ARRAY['00000000-0000-4000-8000-000000000001']::varchar[]) AS user_id
),
old_read_seq AS (
  SELECT
    c.user_id,
    ch.server_id,
    CAST(MAX(c.last_applied_authority_seq) AS BIGINT) AS read_seq
  FROM rw_user_channel_read_cursors_v2 AS c
  JOIN rw_channels AS ch ON ch.id = c.channel_id
  JOIN sample_users AS u ON u.user_id = c.user_id
  GROUP BY c.user_id, ch.server_id
),
new_read_seq AS (
  SELECT r.user_id, r.server_id, r.read_seq
  FROM rw_user_server_read_seq_v1 AS r
  JOIN sample_users AS u ON u.user_id = r.user_id
)
SELECT
  (SELECT COUNT(*) FROM old_read_seq) AS old_rows,
  (SELECT COUNT(*) FROM new_read_seq) AS new_rows,
  COUNT(*) FILTER (
    WHERE o.user_id IS NULL OR n.user_id IS NULL OR o.read_seq IS DISTINCT FROM n.read_seq
  ) AS mismatch_count
FROM old_read_seq AS o
FULL OUTER JOIN new_read_seq AS n
  ON n.user_id = o.user_id AND n.server_id = o.server_id;

-- 2. rw_activity_thread_parents_v1 vs inline rw_inbox_serving_v9 aggregation
WITH sample_users AS (
  SELECT UNNEST(ARRAY['00000000-0000-4000-8000-000000000001']::varchar[]) AS receiver_id
),
old_parents AS (
  SELECT
    i.receiver_id,
    i.server_id,
    i.parent_channel_id,
    CAST(SUM(i.unread_count) AS INT) AS unread_count
  FROM rw_inbox_serving_v9 AS i
  JOIN sample_users AS u ON u.receiver_id = i.receiver_id
  WHERE i.receiver_type = 'user'
    AND i.kind IN ('thread', 'task')
    AND NOT i.mention_only
    AND i.unread_count > 0
    AND i.parent_channel_id IS NOT NULL
  GROUP BY i.receiver_id, i.server_id, i.parent_channel_id
),
new_parents AS (
  SELECT p.receiver_id, p.server_id, p.parent_channel_id, p.unread_count
  FROM rw_activity_thread_parents_v1 AS p
  JOIN sample_users AS u ON u.receiver_id = p.receiver_id
  WHERE p.receiver_type = 'user'
)
SELECT
  (SELECT COUNT(*) FROM old_parents) AS old_rows,
  (SELECT COUNT(*) FROM new_parents) AS new_rows,
  COUNT(*) FILTER (
    WHERE o.receiver_id IS NULL OR n.receiver_id IS NULL OR o.unread_count IS DISTINCT FROM n.unread_count
  ) AS mismatch_count
FROM old_parents AS o
FULL OUTER JOIN new_parents AS n
  ON n.receiver_id = o.receiver_id
 AND n.server_id = o.server_id
 AND n.parent_channel_id = o.parent_channel_id;
