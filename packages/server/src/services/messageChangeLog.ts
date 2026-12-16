// The `message` entity of the change log (RFC 082 §4.4; 0450_change_log.sql).
//
// `message:updated` reaches only connected clients, and message sync pulls by
// sequence, so a client that was away never reads an already-seen message
// again. Every path that changes a message a client already holds writes one
// change_log row here: each `message:updated` producer in
// messageRealtimeProducerRegistry.ts names its writer (or why it has none),
// and messageRealtimeEvents.contract.test.ts checks that the named writer
// calls one of these. Edits, deletes, card updates, reactions (Raft and
// bridged), Slack-bridged edits and attachment previews write in their own
// transaction; action-card state changes write once their transaction has
// committed (actionCardsService.ts emitActionCardMessageUpdated). GET
// /api/sync/changes rebuilds the message for each viewer from its current row
// (routes/sync.ts).
//
// Written in code, not by a trigger on `messages` (Tenny, RFC 082 v1.3): it is
// the most written table, and a trigger would run on every update (reaction
// counts, task shadows, thread ids) and log any future column's update too.
//
// Like every change row it records only which message changed: scope the
// message's channel (`parent_id` = a thread's or task conversation's parent
// channel, whose visibility it inherits, as the channel rows of 0450 do),
// entity `message`, id the message id, op `upsert`; through the log's single
// writer `public.change_log_add`.

import { sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../db/index";

/** One `message` upsert row for `messageId` in its channel's scope, in `executor`'s transaction. */
export async function logMessageChanged(executor: DatabaseExecutor, input: { messageId: string; channelId: string }): Promise<void> {
  await executor.execute(sql`
    SELECT public.change_log_add(c.server_id, 'channel', c.id, c.parent_channel_id, 'message', ${input.messageId}, 'upsert')
    FROM public.channels c
    WHERE c.id = ${input.channelId}::uuid
  `);
}

/**
 * logMessageChanged for a writer that holds only the message id: the scope is
 * the message's own (storage) channel. Logs nothing when the message is gone.
 */
export async function logMessageChangedById(executor: DatabaseExecutor, messageId: string): Promise<void> {
  await executor.execute(sql`
    SELECT public.change_log_add(c.server_id, 'channel', c.id, c.parent_channel_id, 'message', m.id::text, 'upsert')
    FROM public.messages m
    JOIN public.channels c ON c.id = m.channel_id
    WHERE m.id = ${messageId}::uuid
  `);
}

/**
 * One `inbox_row` upsert row for conversation `channelId` in its own scope
 * (`parent_id` = a thread's or task conversation's parent channel), in
 * `executor`'s transaction: a change to one of its messages that every
 * member's Activity row for it may show and no other change_log row says (an
 * edited, deleted or retracted message, a bridged edit, a card update: its
 * preview). With `messageId`, also one for the live thread opened on that
 * message (idx_channels_active_thread_parent, at most one): its Activity row
 * shows the message as `parentMessagePreview`. Read only by a pull with the
 * inbox_row capability (services/syncChanges.ts), which rebuilds the viewer's
 * row; every other pull leaves it out. A person's own row changes (Done
 * watermarks, mutes) are logged by triggers in their user scope.
 */
export async function logInboxRowChanged(executor: DatabaseExecutor, input: { channelId: string; messageId?: string }): Promise<void> {
  await executor.execute(sql`
    SELECT public.change_log_add(c.server_id, 'channel', c.id, c.parent_channel_id, 'inbox_row', c.id::text, 'upsert')
    FROM public.channels c
    WHERE c.id = ${input.channelId}::uuid
  `);
  if (input.messageId === undefined) return;
  await executor.execute(sql`
    SELECT public.change_log_add(c.server_id, 'channel', c.id, c.parent_channel_id, 'inbox_row', c.id::text, 'upsert')
    FROM public.channels c
    WHERE c.parent_message_id = ${input.messageId}::uuid AND c.type = 'thread' AND c.deleted_at IS NULL
  `);
}

/**
 * One `inbox_row` upsert row for the viewer's own Activity row of conversation
 * `channelId` (their local id) in their user scope, as the Done / mute
 * triggers write (0733, no watermark): a change only they see (a message
 * hidden for them: the row's preview, its unread anchor). With `messageId`,
 * also the live thread opened on that message (its `parentMessagePreview`).
 */
export async function logOwnInboxRowChanged(
  executor: DatabaseExecutor,
  input: { serverId: string; userId: string; channelId: string; messageId?: string },
): Promise<void> {
  await executor.execute(sql`
    SELECT public.change_log_add(${input.serverId}::uuid, 'user', ${input.userId}::uuid, NULL, 'inbox_row', ${input.channelId}::text, 'upsert')
  `);
  if (input.messageId === undefined) return;
  await executor.execute(sql`
    SELECT public.change_log_add(${input.serverId}::uuid, 'user', ${input.userId}::uuid, NULL, 'inbox_row', c.id::text, 'upsert')
    FROM public.channels c
    WHERE c.parent_message_id = ${input.messageId}::uuid AND c.type = 'thread' AND c.deleted_at IS NULL
  `);
}
