-- #raft-architecture:#76: read-only comparison of the 081 unread arms with the
-- Postgres unread rule (messageCountsAsUnreadActivitySql and its callers,
-- packages/server/src/services/inboxUnreadEligibility.ts) for the message
-- kinds the arms now read: history-only (counts_unread = false), agents-only
-- (agent_only), quiet for people (quiet_for_people), and a personal mention
-- on a history-only row (counts through the mention arm only).
--
-- $1 is the exact list of target channel ids recorded in the receipt: local,
-- non-joint channels or DMs (no threads), live and active in the last 30 days
-- (rw_target_eligible_v1), with a person and an agent as members. The sample
-- must cover each class: B must report, over all rows, at least one
-- history_only_rows, agent_only_rows (person), quiet_rows (person and agent)
-- and mention_on_history_only. An empty or uncovering sample is not a pass.
--
-- Run A on RisingWave and B on Postgres (the ordinary read roles), as close in
-- time as possible, after CDC settles. Each SELECT separately; the operator's
-- 30 s deadline; a timeout is NOT success. They return ids and counts only,
-- no content. Join A and B on (receiver_type, receiver_id, target_id):
-- unread_count, first_unread_seq (where A has it) and mention_unread must be
-- equal on every row whose A.null_kind_rows is 0 (B lists only members with a
-- message after their cursor: a row missing from B is zeros). A row with null_kind_rows > 0
-- holds messages CDC has not refreshed since step 01 (they read as the
-- Postgres default in RW, by decision); it is reported, not compared. B's
-- agent_only_drift must be 0 everywhere: the arms read the agent_only column,
-- Postgres reads the agents-only subtypes.

-- A. RisingWave: the arms of this generation for the sample targets.
-- Normal and muted-full arms together give every member's full count (a
-- target is in exactly one of them per receiver); first_unread_seq comes from
-- the normal arm only.
WITH arms AS (
  SELECT receiver_type, receiver_id, target_id, unread_count, first_unread_seq
  FROM rw_inbox_normal_jcm_v1 WHERE target_id = ANY($1::varchar[])
  UNION ALL
  SELECT receiver_type, receiver_id, target_id, unread_count, CAST(NULL AS BIGINT)
  FROM rw_inbox_muted_full_jcm_v1 WHERE target_id = ANY($1::varchar[])
), mentions AS (
  SELECT receiver_type, receiver_id, target_id, mention_unread
  FROM rw_inbox_mention_jcm_v1 WHERE target_id = ANY($1::varchar[])
), null_kind AS (
  SELECT a.receiver_type, a.receiver_id, a.target_id, COUNT(u.seq) AS null_kind_rows
  FROM arms AS a
  LEFT JOIN rw_receiver_cursors_v1 AS rc
    ON rc.receiver_type = a.receiver_type AND rc.receiver_id = a.receiver_id AND rc.channel_id = a.target_id
  LEFT JOIN rw_message_target_v5 AS u
    ON u.target_id = a.target_id AND u.seq > COALESCE(rc.last_read_seq, 0)
   AND (u.counts_unread IS NULL OR u.agent_only IS NULL OR u.quiet_for_people IS NULL)
  GROUP BY a.receiver_type, a.receiver_id, a.target_id
)
SELECT COALESCE(a.receiver_type, m.receiver_type) AS receiver_type,
       COALESCE(a.receiver_id, m.receiver_id) AS receiver_id,
       COALESCE(a.target_id, m.target_id) AS target_id,
       COALESCE(a.unread_count, 0) AS unread_count, a.first_unread_seq,
       COALESCE(m.mention_unread, 0) AS mention_unread,
       COALESCE(n.null_kind_rows, 0) AS null_kind_rows
FROM arms AS a
FULL JOIN mentions AS m
  ON m.receiver_type = a.receiver_type AND m.receiver_id = a.receiver_id AND m.target_id = a.target_id
LEFT JOIN null_kind AS n
  ON n.receiver_type = a.receiver_type AND n.receiver_id = a.receiver_id AND n.target_id = a.target_id
ORDER BY 1, 2, 3;

-- B. Postgres: the same rows from the canonical rule. A member's messages after
-- its read cursor; unread = not its own, not a system message it caused, and
-- of a kind that counts (counts_unread; for a person also not quiet_for_people
-- and not an agents-only subtype; never a noise subtype). The two literal
-- lists are ACTIVITY_UNCOUNTED_SYSTEM_SUBTYPES and AGENT_ONLY_SYSTEM_SUBTYPES
-- (pinned by internalAgentApi.inboxEligibility.test.ts). mention_unread: a
-- notifying personal mention after the cursor, whatever the message's kind.
WITH members AS (
  SELECT 'user' AS receiver_type, ch.user_id::text AS receiver_id, ch.channel_id AS target_id,
         COALESCE(uc.last_read_seq, 0)::bigint AS last_read
  FROM channel_humans ch
  LEFT JOIN user_channel_read_cursors uc ON uc.user_id = ch.user_id AND uc.channel_id = ch.channel_id
  WHERE ch.channel_id = ANY($1::uuid[])
  UNION ALL
  SELECT 'agent', ca.agent_id::text, ca.channel_id,
         COALESCE(ac.last_read_seq8, ac.last_read_seq, 0)::bigint
  FROM channel_agents ca
  LEFT JOIN agent_channel_read_cursors ac ON ac.agent_id = ca.agent_id AND ac.channel_id = ca.channel_id
  WHERE ca.channel_id = ANY($1::uuid[])
), pending AS (
  SELECT mb.receiver_type, mb.receiver_id, mb.target_id, m.seq, m.counts_unread, m.agent_only, m.quiet_for_people,
         NOT (m.sender_type = mb.receiver_type AND m.sender_id = mb.receiver_id)
           AND NOT COALESCE(m.message_type = 'system' AND m.causal_actor_type = mb.receiver_type AND m.causal_actor_id = mb.receiver_id, FALSE)
           AND (m.system_subtype IS NULL OR m.system_subtype NOT IN ('channel.self_unfollow_thread', 'task.deleted_summary'))
           AND m.counts_unread
           AND (mb.receiver_type <> 'user' OR (NOT m.quiet_for_people
             AND NOT COALESCE(m.system_subtype IN ('agent.server_role_hint', 'channel.self_unfollow_thread'), FALSE))) AS counts,
         EXISTS (
           SELECT 1 FROM message_mentions mm
           WHERE mm.message_id = m.id AND mm.target_type = mb.receiver_type AND mm.target_id::text = mb.receiver_id
             AND (mm.notifiable_at_send OR mm.notified_at IS NOT NULL)
         ) AS mentioned,
         (m.agent_only IS DISTINCT FROM (m.message_type = 'system'
           AND COALESCE(m.system_subtype IN ('agent.server_role_hint', 'channel.self_unfollow_thread'), FALSE))) AS agent_only_drift
  FROM members mb
  JOIN messages m ON m.channel_id = mb.target_id AND m.seq > mb.last_read
)
SELECT receiver_type, receiver_id, target_id,
       COUNT(*) FILTER (WHERE counts) AS unread_count,
       MIN(seq) FILTER (WHERE counts) AS first_unread_seq,
       COUNT(*) FILTER (WHERE mentioned) AS mention_unread,
       COUNT(*) FILTER (WHERE NOT counts_unread) AS history_only_rows,
       COUNT(*) FILTER (WHERE agent_only) AS agent_only_rows,
       COUNT(*) FILTER (WHERE quiet_for_people) AS quiet_rows,
       COUNT(*) FILTER (WHERE mentioned AND NOT counts_unread) AS mention_on_history_only,
       COUNT(*) FILTER (WHERE agent_only_drift) AS agent_only_drift
FROM pending
GROUP BY receiver_type, receiver_id, target_id
ORDER BY 1, 2, 3;
