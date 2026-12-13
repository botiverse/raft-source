import { sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../db";
import { currentConversationNoticeRecipients } from "../platform/conversations";

/** A daemon receipt, including one for a delivery routed to a Worker, is
 * evidence independent of the contiguous read cursor. A recorded mention
 * or a server decision to send it is insufficient. */
export async function messageChangeRecipients(
  tx: DatabaseExecutor,
  source: { serverId: string; messageId: string; localChannelId: string; createdAt: Date; seq: number },
  actor: { type: "user" | "agent"; id: string },
  previewReaders: readonly string[],
): Promise<Set<string>> {
  const candidates = await tx.execute<{ agent_id: string }>(sql`
    SELECT agent_id FROM agent_channel_read_cursors
      WHERE channel_id = ${source.localChannelId}::uuid AND last_read_seq >= ${source.seq}
    UNION
    SELECT agent_id FROM agent_worker_events WHERE server_id = ${source.serverId}::uuid
      AND created_at >= ${source.createdAt.toISOString()}
      AND kind = 'delivered' AND data->>'messageId' = ${source.messageId}
    UNION
    SELECT pending.agent_id FROM agent_inbox_events_pending_acks pending
      JOIN server_agent_members member ON member.agent_id = pending.agent_id
        AND member.server_id = ${source.serverId}::uuid
      WHERE pending.seqs @> jsonb_build_array(${source.seq}::bigint)
        AND NOT EXISTS (SELECT 1 FROM messages WHERE seq = ${source.seq} AND id <> ${source.messageId}::uuid)
    UNION
    SELECT agent_id FROM mention_delivery_occurrences
      WHERE message_id = ${source.messageId}::uuid
        AND (daemon_received_at IS NOT NULL OR daemon_pending_at IS NOT NULL
          OR daemon_drained_at IS NOT NULL OR acked_at IS NOT NULL)
  `);
  const ids = [...new Set([...candidates.rows.map(row => row.agent_id), ...previewReaders])]
    .filter(id => actor.type !== "agent" || id !== actor.id);
  return currentConversationNoticeRecipients(source.serverId, source.localChannelId, ids, tx);
}
