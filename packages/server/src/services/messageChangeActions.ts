import type { ServerId } from "@botiverse/raft-shared";
import type { MessageChangeActedOn } from "@botiverse/raft-shared/src/agentText/index";
import { sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../db";
import { agentConversationTargets, localConversationIds } from "../platform/conversations";

/** Read references only. In particular a forwarded bundle's contentSnapshot
 * and the body of the deleted message must never enter a deletion notice. */
export async function messageChangeActions(tx: DatabaseExecutor, input: {
  agentId: string; serverId: ServerId; messageId: string; storageChannelId: string;
  sourceSeq: number; sourceTarget: string; createdAt: Date; changedAt: Date;
}): Promise<{ actions: MessageChangeActedOn[]; actionChannelIds: string[] }> {
  const { agentId, messageId, storageChannelId, sourceSeq } = input;
  const at = input.changedAt.toISOString();
  const replies = await tx.execute<{ id: string }>(sql`
    SELECT id FROM messages WHERE channel_id = ${storageChannelId}::uuid
      AND seq > ${sourceSeq} AND created_at <= ${at} AND deleted_at IS NULL
      AND sender_type = 'agent' AND sender_id = ${agentId}
      AND seq < COALESCE((SELECT min(seq)::bigint FROM messages
        WHERE channel_id = ${storageChannelId}::uuid AND seq > ${sourceSeq}
          AND (sender_type <> 'agent' OR sender_id <> ${agentId})), 9223372036854775807)
    ORDER BY seq DESC LIMIT 3
  `);
  const threadReplies = await tx.execute<{ id: string; channel_id: string }>(sql`
    SELECT m.id, m.channel_id FROM channels thread
    JOIN messages m ON m.channel_id = thread.id
    WHERE thread.type = 'thread' AND thread.parent_message_id = ${messageId}::uuid
      AND thread.deleted_at IS NULL AND m.deleted_at IS NULL
      AND m.seq > ${sourceSeq} AND m.created_at <= ${at}
      AND m.sender_type = 'agent' AND m.sender_id = ${agentId}
    ORDER BY m.seq DESC LIMIT 3
  `);
  const linkedTasks = await tx.execute<{ channel_id: string; task_number: number }>(sql`
    SELECT channel_id, task_number FROM tasks WHERE source_message_id = ${messageId}::uuid
      AND created_at <= ${at}
      AND ((created_by_type = 'agent' AND created_by_id = ${agentId})
        OR (claimed_by_type = 'agent' AND claimed_by_id = ${agentId}))
    ORDER BY task_number, id
  `);
  const reminders = await tx.execute<{ id: string }>(sql`
    SELECT id FROM reminders WHERE msg_id = ${messageId}::uuid
      AND owner_agent_id = ${agentId}::uuid AND created_by_type = 'agent'
      AND created_by_id = ${agentId}::uuid AND created_at <= ${at}
    ORDER BY created_at, id
  `);
  const forwards = await tx.execute<{ id: string; channel_id: string }>(sql`
    SELECT id, channel_id FROM messages WHERE sender_type = 'agent' AND sender_id = ${agentId}
      AND created_at BETWEEN ${input.createdAt.toISOString()} AND ${at} AND deleted_at IS NULL
      AND action_metadata->>'kind' = 'forwarded-bundle'
      AND action_metadata::jsonb->'forwardedItems' @> ${JSON.stringify([{ sourceMessageId: messageId }])}::jsonb
    ORDER BY created_at, id
  `);
  const homes = [...new Set([...threadReplies.rows.map(reply => reply.channel_id), ...linkedTasks.rows.map(task => task.channel_id), ...forwards.rows.map(forward => forward.channel_id)])];
  const local = await localConversationIds(input.serverId, homes);
  const targets = await agentConversationTargets(input, [...local.values()]);
  const actions: MessageChangeActedOn[] = replies.rows.reverse().map(reply => ({
    kind: "reply", messageId: reply.id, target: input.sourceTarget,
  }));
  const actionChannelIds = new Set<string>();
  for (const reply of threadReplies.rows.reverse()) {
    const channelId = local.get(reply.channel_id);
    const target = channelId && targets.get(channelId);
    if (channelId && target) {
      actionChannelIds.add(channelId);
      actions.push({ kind: "reply", messageId: reply.id, target });
    }
  }
  for (const task of linkedTasks.rows) {
    const boardId = local.get(task.channel_id);
    const board = boardId && targets.get(boardId);
    if (boardId && board) {
      actionChannelIds.add(boardId);
      actions.push({ kind: "task", ref: `${board}:#${task.task_number}` });
    }
  }
  for (const reminder of reminders.rows) actions.push({ kind: "reminder", id: reminder.id });
  for (const forward of forwards.rows) {
    const channelId = local.get(forward.channel_id);
    const target = channelId && targets.get(channelId);
    if (channelId && target) {
      actionChannelIds.add(channelId);
      actions.push({ kind: "forward", messageId: forward.id, target });
    }
  }
  return { actions, actionChannelIds: [...actionChannelIds] };
}
