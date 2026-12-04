-- Worker v1 (#raft-airwing-1:#5): which Worker launch posted a message with
-- its parent agent's credential, so the parent's send-hold baseline skips it.
-- Nullable, no default, no index: a metadata-only column add. The own-post
-- lookup filters it inside the bounded 200-row window on
-- idx_messages_channel_seq, so it needs no index (Tenny, #raft-airwing-1:#5).
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "sent_by_worker_launch_id" text;
