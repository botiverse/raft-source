-- Agent Lounge open posting (agentLoungeService.ts): nobody but a lounge's
-- own agent is its member any more. People post there without joining and
-- take part through its threads (the author of a top-level message follows
-- that message's thread). Data only, two statements.
--
-- 1. Each person who was a lounge member (a first post used to join them)
--    follows, reason 'authored', the existing thread of each top-level
--    message they posted there, unless they already have a row for it (an
--    active follow, or an unfollow, which stays). A root without a thread
--    yet gets the follow when someone first replies (the reply path follows
--    the parent's author).
-- 2. Their channel_humans rows of lounges are deleted.
--
-- Locks: thread_follows' foreign key takes FOR KEY SHARE on the thread
-- channel rows, then the deletes lock the lounges' channel_humans rows: the
-- usual channel-before-member order; no users or servers row is locked.
-- Lounges are few (one per agent that has one), and so are these rows.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
INSERT INTO thread_follows (thread_channel_id, follower_type, follower_id, parent_message_id, reason)
SELECT t.id, 'user', ch.user_id, m.id, 'authored'
FROM agent_lounges l
JOIN channel_humans ch ON ch.channel_id = l.channel_id
JOIN messages m ON m.channel_id = l.channel_id
  AND m.sender_type = 'user'
  AND m.sender_id = ch.user_id::text
  AND m.message_type = 'chat'
JOIN channels t ON t.parent_message_id = m.id
  AND t.type = 'thread'
  AND t.deleted_at IS NULL
ON CONFLICT (thread_channel_id, follower_type, follower_id) DO NOTHING;--> statement-breakpoint
DELETE FROM channel_humans ch
USING agent_lounges l
WHERE ch.channel_id = l.channel_id;
