// Unmute catch-up skip windows (#wg-ax:#59): per agent and regular channel,
// each [muted_from_seq, muted_through_seq] range recorded when an agent
// unmutes a channel that received messages while muted.
//
// - Resume catch-up (`buildResumeCatchupBatch`) skips ordinary messages inside
//   these ranges while keeping piercing messages (personal @mentions, task
//   assignments, and inbox notification facts), pre-mute unread, and
//   post-unmute messages.
// - `raft inbox check` and `POST /internal/agent-api/channels/:id/unmute` count
//   unread suppressed messages in these ranges so the agent can choose to read
//   the latest or dismiss them.
// - Pruned on the next unmute transaction (for windows at or below the read
//   position), and cleared on channel join/leave — never deleted on hot
//   send/read/ack paths. PG-only (not replicated to RisingWave).

import { and, eq, gt, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import {
  agentChannelUnmuteWindows,
  inboxNotificationFacts,
  messageMentions,
  messages,
} from "../db/schema";
import { messageUnreadEligibleForReceiverSql } from "./inboxUnreadEligibility";
import { getHistoryCutoff, getServerPlan } from "./planService";

export type AgentChannelUnmuteWindow = {
  mutedFromSeq: number;
  mutedThroughSeq: number;
};

/**
 * Record one [mutedFromSeq, mutedThroughSeq] skip window when an agent unmutes
 * a channel. No-op if nothing was posted during the muted period.
 */
export async function recordAgentChannelUnmuteWindow(
  agentId: string,
  channelId: string,
  mutedFromSeq: number,
  mutedThroughSeq: number,
  executor: DatabaseExecutor = getDb(),
): Promise<boolean> {
  if (!Number.isSafeInteger(mutedFromSeq) || !Number.isSafeInteger(mutedThroughSeq)) return false;
  const normalizedFrom = Math.max(1, mutedFromSeq);
  if (mutedFromSeq < 0 || mutedThroughSeq < normalizedFrom) return false;
  await executor
    .insert(agentChannelUnmuteWindows)
    .values({
      agentId,
      channelId,
      mutedFromSeq: normalizedFrom,
      mutedThroughSeq,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [
        agentChannelUnmuteWindows.agentId,
        agentChannelUnmuteWindows.channelId,
        agentChannelUnmuteWindows.mutedFromSeq,
      ],
      set: {
        mutedThroughSeq: sql`GREATEST(${agentChannelUnmuteWindows.mutedThroughSeq}, EXCLUDED.muted_through_seq)`,
        updatedAt: new Date(),
      },
    });
  return true;
}

/** Drop skip windows already covered by the agent's read position (`muted_through_seq <= readSeq`). */
export async function pruneAgentChannelUnmuteWindowsThrough(
  agentId: string,
  channelId: string,
  readSeq: number,
  executor: DatabaseExecutor = getDb(),
): Promise<void> {
  if (!Number.isSafeInteger(readSeq) || readSeq <= 0) return;
  await executor
    .delete(agentChannelUnmuteWindows)
    .where(and(
      eq(agentChannelUnmuteWindows.agentId, agentId),
      eq(agentChannelUnmuteWindows.channelId, channelId),
      lte(agentChannelUnmuteWindows.mutedThroughSeq, readSeq),
    ));
}

/** Delete every unmute skip window for an agent on a channel (join/leave/removal). */
export async function forgetAgentChannelUnmuteWindows(
  agentId: string,
  channelId: string,
  executor: DatabaseExecutor = getDb(),
): Promise<void> {
  await executor
    .delete(agentChannelUnmuteWindows)
    .where(and(
      eq(agentChannelUnmuteWindows.agentId, agentId),
      eq(agentChannelUnmuteWindows.channelId, channelId),
    ));
}

/** Load recorded unmute skip windows for one agent across the named channels. */
export async function listAgentChannelUnmuteWindows(
  agentId: string,
  channelIds: readonly string[],
  opts: { minThroughSeqExclusive?: number; executor?: DatabaseExecutor } = {},
): Promise<Map<string, AgentChannelUnmuteWindow[]>> {
  const out = new Map<string, AgentChannelUnmuteWindow[]>();
  const ids = [...new Set(channelIds.filter(Boolean))];
  if (ids.length === 0) return out;
  const executor = opts.executor ?? getDb();
  const conditions = [
    eq(agentChannelUnmuteWindows.agentId, agentId),
    inArray(agentChannelUnmuteWindows.channelId, ids),
  ];
  if (typeof opts.minThroughSeqExclusive === "number" && Number.isSafeInteger(opts.minThroughSeqExclusive)) {
    conditions.push(gt(agentChannelUnmuteWindows.mutedThroughSeq, opts.minThroughSeqExclusive));
  }
  const rows = await executor
    .select({
      channelId: agentChannelUnmuteWindows.channelId,
      mutedFromSeq: agentChannelUnmuteWindows.mutedFromSeq,
      mutedThroughSeq: agentChannelUnmuteWindows.mutedThroughSeq,
    })
    .from(agentChannelUnmuteWindows)
    .where(and(...conditions));
  for (const row of rows) {
    const existing = out.get(row.channelId) ?? [];
    existing.push({ mutedFromSeq: Number(row.mutedFromSeq), mutedThroughSeq: Number(row.mutedThroughSeq) });
    out.set(row.channelId, existing);
  }
  return out;
}

/**
 * Messages that pierce channel mute for an agent: personal notifiable @mentions,
 * task assignments to this agent, or promoted inbox notification facts. Shared
 * by resume catch-up and muted-period unread counting so both agree exactly.
 */
export function agentMessagePiercesMuteSql(agentId: string): SQL {
  return sql`(
    COALESCE(
      ${messages.senderType} <> 'external_projection'
        AND ${messages.taskAssigneeType} = 'agent'
        AND ${messages.taskAssigneeId} = ${agentId},
      FALSE
    )
    OR EXISTS (
      SELECT 1 FROM ${messageMentions}
      WHERE ${messageMentions.messageId} = ${messages.id}
        AND ${messageMentions.targetType} = 'agent' AND ${messageMentions.targetId} = ${agentId}
        AND (${messageMentions.notifiableAtSend} OR ${messageMentions.notifiedAt} IS NOT NULL)
    )
    OR EXISTS (
      SELECT 1 FROM ${inboxNotificationFacts}
      WHERE ${inboxNotificationFacts.messageId} = ${messages.id}
        AND ${inboxNotificationFacts.receiverType} = 'agent' AND ${inboxNotificationFacts.receiverId} = ${agentId}
    )
  )`;
}

/** True when `messages.seq` falls inside any recorded [mutedFromSeq, mutedThroughSeq] window. */
export function agentMessageInUnmuteWindowsSql(windows: readonly AgentChannelUnmuteWindow[]): SQL {
  if (windows.length === 0) return sql`FALSE`;
  const clauses = windows.map((w) => sql`(${messages.seq} >= ${w.mutedFromSeq} AND ${messages.seq} <= ${w.mutedThroughSeq})`);
  return clauses.length === 1 ? clauses[0]! : sql`(${or(...clauses)})`;
}

export type MutedPeriodUnreadChannelInput = {
  /** Agent-facing channel id (key of `agent_channel_unmute_windows`). */
  channelId: string;
  /** Storage channel id where `messages` rows live (canonical channel for joint channels). */
  storageChannelId: string;
  lastReadSeq: number;
};

/**
 * Count unread non-piercing messages inside recorded unmute skip windows for
 * each channel. Fast-paths with zero `messages` queries when the agent has no
 * active skip windows on the given channels. Counts only what the agent may
 * read: messages after the plan's history cutoff of `serverId` (the agent's
 * server), as resume catch-up and `raft message read` read them; a Free
 * server's older rows are never counted.
 */
export async function countAgentMutedPeriodUnreadForChannels(input: {
  agentId: string;
  /** The agent's server: its plan's history cutoff bounds the count. */
  serverId: string;
  channels: readonly MutedPeriodUnreadChannelInput[];
  executor?: DatabaseExecutor;
}): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (input.channels.length === 0) return out;
  const executor = input.executor ?? getDb();
  const windowsByChannel = await listAgentChannelUnmuteWindows(
    input.agentId,
    input.channels.map((ch) => ch.channelId),
    { executor },
  );
  if (windowsByChannel.size === 0) return out;

  const pierceSql = agentMessagePiercesMuteSql(input.agentId);
  const unreadEligibleSql = messageUnreadEligibleForReceiverSql({ type: "agent", id: input.agentId });

  const candidates = input.channels.flatMap((channel) => {
    const allWindows = windowsByChannel.get(channel.channelId);
    if (!allWindows || allWindows.length === 0) return [];
    const activeWindows = allWindows.filter((w) => w.mutedThroughSeq > channel.lastReadSeq);
    if (activeWindows.length === 0) return [];
    return [{ channel, activeWindows }];
  });
  if (candidates.length === 0) return out;
  const historyCutoff = getHistoryCutoff(await getServerPlan(input.serverId));

  const storageToChannelIds = new Map<string, string[]>();
  const channelClauses: SQL[] = [];
  for (const { channel, activeWindows } of candidates) {
    const existing = storageToChannelIds.get(channel.storageChannelId) ?? [];
    existing.push(channel.channelId);
    storageToChannelIds.set(channel.storageChannelId, existing);
    channelClauses.push(and(
      eq(messages.channelId, channel.storageChannelId),
      gt(messages.seq, channel.lastReadSeq),
      agentMessageInUnmuteWindowsSql(activeWindows),
    )!);
  }

  const rows = await executor
    .select({
      storageChannelId: messages.channelId,
      count: sql<number>`COUNT(*)::int`,
    })
    .from(messages)
    .where(and(
      channelClauses.length === 1 ? channelClauses[0]! : or(...channelClauses),
      unreadEligibleSql,
      sql`NOT ${pierceSql}`,
      ...(historyCutoff ? [gt(messages.createdAt, historyCutoff)] : []),
    ))
    .groupBy(messages.channelId);

  for (const row of rows) {
    const count = Number(row.count ?? 0);
    if (count <= 0) continue;
    for (const channelId of storageToChannelIds.get(row.storageChannelId) ?? []) {
      out.set(channelId, count);
    }
  }
  return out;
}
