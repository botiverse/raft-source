// "Waiting on you" (shared agentInboxWaiting.ts): the agent inbox rows where a
// person is waiting on the agent, and since when. A person waits where an
// unread message from them (sender_type 'user', a chat message, not deleted)
// is
//   - in a DM with the agent, or a thread / task conversation in one; or
//   - a personal @mention of the agent (a message_mentions row for it, which
//     only personal mentions write; a task assignment alone writes none),
//     notifiable, after the read position.
// The earliest such message is the wait. An agent's DM or mention never is.
//
// With the plan's history cutoff (a Free server: getAgentHistoryCutoff, the
// agent's server's plan, as resume catch-up and the inbox counts apply it),
// only a message created after the cutoff can be the wait (#triage:#669),
// so `waitingSince` / `longestSince` never show a time before the window
// (counts and times only, never content). created_at > cutoff is checked
// per message, and that check is the guarantee: a message stored late with
// an older time is never the wait.
//
// Each scan also starts near the window's first message by seq, so a
// conversation read long before the window still scans its first
// AGENT_INBOX_WAITING_SCAN_ROWS rows inside it instead of its aged backlog.
// Message seq is one global sequence, so one bound serves every
// conversation: the lower of the seq just below the oldest message created
// after the cutoff and the seq of the newest message created at or before
// it (idx_messages_created_at, two one-row lookups per statement). On
// equal times: the lowest seq after the cutoff, so a whole tie group inside
// the window is scanned; the highest at or before it, which skips only aged
// messages. The bound is best effort: it assumes created_at rises
// with seq, and a message stored late breaks that (an external projection
// keeps the provider's time; created_at is the inserting transaction's
// start). Because the bound is global, one such message on any server would
// push it up for every server if it were the only lookup. Taking the lower
// of the two lookups means a single late message on either side of the
// cutoff does not raise it; only late messages on both sides at once can.
// A bound that is too high only skips messages stored below it: a missing
// mark (as for a scan that finds nothing), never an earlier time.
//
// Cost (the query plans and worst cases are in the PR notes): one statement
// per rule, each an unnest of at most AGENT_INBOX_WAITING_SCAN_MAX
// conversations (newest activity first) with a LATERAL that range-scans at
// most AGENT_INBOX_WAITING_SCAN_ROWS index rows per conversation from its
// read position up and stops at the first message a person sent:
//   DMs:      idx_messages_channel_seq (channel_id, seq);
//   mentions: idx_message_mentions_inbox (target_type, target_id, channel_id,
//             message_seq), each candidate joined to its message by id; one
//             scan per channel the conversation's mentions can be filed under
//             (its own, its storage, and in a joint conversation each active
//             server's local channel: idx_joint_channels_canonical, then the
//             joint_channel_servers primary key).
// A conversation whose first AGENT_INBOX_WAITING_SCAN_ROWS unread rows are
// all an agent's (or deleted, or system lines) is not marked: a known gap,
// never a wrong mark.
//
// It only decides order, so it never fails its caller: a failed read (timeout,
// pool error) leaves every row unmarked, the lists then read as before, and
// the failure is a trace event (AGENT_INBOX_WAITING_EVENT), as is each read's
// cost (Tenny, #wg-ax:#53 b4482e71).
import { sql } from "drizzle-orm";

import { getDb } from "../db/index";
import { messageMentions, messages } from "../db/schema";
import { recordTraceEvent } from "../tracing/semanticTrace";
import type { AgentInboxChainRow } from "./channelService";
import { getAgentHistoryCutoff } from "./planService";

/** At most this many conversations are probed per rule per call (newest activity first). */
export const AGENT_INBOX_WAITING_SCAN_MAX = 200;

/** At most this many unread messages (DMs) or mention rows (mentions) are looked at per conversation. */
export const AGENT_INBOX_WAITING_SCAN_ROWS = 20;

/** Since when a person is waiting: the seq and time (ISO) of the qualifying message. */
export type AgentInboxWaiting = { seq: number; at: string };

export type AgentInboxWaitingRow = Pick<
  AgentInboxChainRow,
  "targetId" | "storageChannelId" | "kind" | "parentChannelType" | "lastReadSeq" | "mentionUnread" | "activitySeq"
>;

/** A DM, or a thread or task conversation in one. */
export function isAgentInboxDmRow(row: Pick<AgentInboxChainRow, "kind" | "parentChannelType">): boolean {
  return row.kind === "dm" || ((row.kind === "thread" || row.kind === "task") && row.parentChannelType === "dm");
}

/** The rows a person is waiting on, by target id (the view's target_id). */
export const AGENT_INBOX_WAITING_EVENT = "server.agent_inbox.waiting";

/**
 * `historyCutoff`: the agent's history cutoff when the caller already read it
 * (null: none); unset, it is read here (one query, the agent joined to its
 * server's plan).
 */
export async function readAgentInboxWaiting(
  agentId: string,
  rows: readonly AgentInboxWaitingRow[],
  historyCutoff?: Date | null,
): Promise<Map<string, AgentInboxWaiting>> {
  const waiting = new Map<string, AgentInboxWaiting>();
  if (rows.length === 0) return waiting;
  const unique = [...new Map(rows.map((row) => [row.targetId, row])).values()];
  const dmCandidates = Math.min(unique.filter(isAgentInboxDmRow).length, AGENT_INBOX_WAITING_SCAN_MAX);
  const mentionProbes = Math.min(unique.filter((row) => row.mentionUnread > 0).length, AGENT_INBOX_WAITING_SCAN_MAX);
  const startedAt = performance.now();
  try {
    const cutoff = historyCutoff === undefined ? await getAgentHistoryCutoff(agentId) : historyCutoff ?? undefined;
    const [dms, mentions] = await Promise.all([
      firstPersonDmMessages(unique, cutoff),
      firstPersonMentions(agentId, unique, cutoff),
    ]);
    for (const found of [dms, mentions]) {
      for (const [targetId, candidate] of found) {
        const known = waiting.get(targetId);
        if (!known || candidate.seq < known.seq) waiting.set(targetId, candidate);
      }
    }
  } catch (error) {
    recordAgentInboxWaitingRead({ stage: "probe", startedAt, dmCandidates, mentionProbes, marked: 0, error });
    return new Map();
  }
  recordAgentInboxWaitingRead({ stage: "probe", startedAt, dmCandidates, mentionProbes, marked: waiting.size });
  return waiting;
}

/**
 * A read that only feeds the waiting order (the candidate rows, their read
 * positions): on failure, `fallback`, with the error as a trace event.
 */
export async function bestEffortAgentInboxWaiting<T>(stage: string, read: () => Promise<T>, fallback: T): Promise<T> {
  const startedAt = performance.now();
  try {
    return await read();
  } catch (error) {
    recordAgentInboxWaitingRead({ stage, startedAt, error });
    return fallback;
  }
}

function recordAgentInboxWaitingRead(input: {
  stage: string;
  startedAt: number;
  dmCandidates?: number;
  mentionProbes?: number;
  marked?: number;
  error?: unknown;
}): void {
  recordTraceEvent(AGENT_INBOX_WAITING_EVENT, {
    stage: input.stage,
    duration_ms: Math.round(performance.now() - input.startedAt),
    ...(input.dmCandidates !== undefined ? { dm_candidates: input.dmCandidates } : {}),
    ...(input.mentionProbes !== undefined ? { mention_probes: input.mentionProbes } : {}),
    ...(input.marked !== undefined ? { rows_marked: input.marked } : {}),
    failed: input.error !== undefined,
    ...(input.error !== undefined ? { error: input.error instanceof Error ? input.error.name + ": " + input.error.message.slice(0, 200) : String(input.error).slice(0, 200) } : {}),
  });
}

/**
 * With a cutoff: the seq a scan starts above (see the module comment;
 * GREATEST(read position, this) skips the aged messages by index), and the
 * per-message time check, the guarantee. Without one: nothing. LEAST and
 * GREATEST ignore NULL, so with no message on one side of the cutoff the
 * other lookup decides, and with none at all the scan starts at the read
 * position.
 */
function historyWindow(cutoff: Date | undefined, createdAt: ReturnType<typeof sql.raw>) {
  if (!cutoff) return { floor: sql`NULL::bigint`, inWindow: sql`TRUE` };
  return {
    floor: sql`LEAST(
      (SELECT ${messages.seq} - 1 FROM ${messages} WHERE ${messages.createdAt} > ${cutoff} ORDER BY ${messages.createdAt}, ${messages.seq} LIMIT 1),
      (SELECT ${messages.seq} FROM ${messages} WHERE ${messages.createdAt} <= ${cutoff} ORDER BY ${messages.createdAt} DESC, ${messages.seq} DESC LIMIT 1))`,
    inWindow: sql`${createdAt} > ${cutoff}`,
  };
}

const newestFirst = (rows: readonly AgentInboxWaitingRow[]) =>
  [...rows].sort((a, b) => b.activitySeq - a.activitySeq).slice(0, AGENT_INBOX_WAITING_SCAN_MAX);

function collect(result: { rows: unknown[] }): Map<string, AgentInboxWaiting> {
  const out = new Map<string, AgentInboxWaiting>();
  for (const row of result.rows as Array<Record<string, unknown>>) {
    const targetId = String(row.target_id);
    const candidate = { seq: Number(row.seq), at: toIso(row.created_at) };
    const known = out.get(targetId);
    if (!known || candidate.seq < known.seq) out.set(targetId, candidate);
  }
  return out;
}

/**
 * Per DM row (a DM, or a thread / task conversation in one): its first
 * unread chat message a person sent, not deleted, among the first
 * AGENT_INBOX_WAITING_SCAN_ROWS messages after the read position (the
 * agent's own messages are an agent's, so they never count).
 */
async function firstPersonDmMessages(rows: readonly AgentInboxWaitingRow[], cutoff: Date | undefined): Promise<Map<string, AgentInboxWaiting>> {
  const candidates = newestFirst(rows.filter(isAgentInboxDmRow));
  if (candidates.length === 0) return new Map();
  const window = historyWindow(cutoff, sql.raw("scanned.created_at"));
  return collect(await getDb().execute(sql`
    WITH w AS MATERIALIZED (SELECT ${window.floor} AS floor_seq)
    SELECT t.target_id, f.seq, f.created_at
    FROM w CROSS JOIN unnest(
      ${sql.param(candidates.map((row) => row.storageChannelId))}::uuid[],
      ${sql.param(candidates.map((row) => row.lastReadSeq))}::bigint[],
      ${sql.param(candidates.map((row) => row.targetId))}::text[]
    ) AS t(channel_id, after_seq, target_id)
    CROSS JOIN LATERAL (
      SELECT scanned.seq, scanned.created_at
      FROM (
        SELECT m.seq, m.created_at, m.sender_type, m.message_type, m.deleted_at
        FROM ${messages} AS m
        WHERE m.channel_id = t.channel_id AND m.seq > GREATEST(t.after_seq, w.floor_seq)
        ORDER BY m.seq
        LIMIT ${AGENT_INBOX_WAITING_SCAN_ROWS}
      ) AS scanned
      WHERE scanned.sender_type = 'user' AND scanned.message_type = 'chat' AND scanned.deleted_at IS NULL
        AND ${window.inWindow}
      ORDER BY scanned.seq
      LIMIT 1
    ) AS f
  `));
}

/**
 * Per conversation with an unread mention: the lowest-seq notifiable mention
 * of the agent after its read position that a person sent, among its first
 * AGENT_INBOX_WAITING_SCAN_ROWS such mention rows in each channel its
 * mention rows can be filed under (below), mapped back to the target.
 */
async function firstPersonMentions(agentId: string, rows: readonly AgentInboxWaitingRow[], cutoff: Date | undefined): Promise<Map<string, AgentInboxWaiting>> {
  const candidates = newestFirst(rows.filter((row) => row.mentionUnread > 0));
  if (candidates.length === 0) return new Map();
  // A mention row names the channel its message was sent in: in a joint
  // conversation that is the sender's server's local channel, not this
  // agent's nor the storage one. So each conversation probes its own id, its
  // storage id and every active local channel of the joint stored there (the
  // same mapping rw_inbox_mention_v7 counts mention_unread by; active only, as
  // there). Not joint: the lookup finds nothing and one id is probed, as before.
  const window = historyWindow(cutoff, sql.raw("m.created_at"));
  return collect(await getDb().execute(sql`
    WITH w AS MATERIALIZED (SELECT ${window.floor} AS floor_seq)
    SELECT t.target_id, f.seq, f.created_at
    FROM w CROSS JOIN unnest(
      ${sql.param(candidates.map((row) => row.storageChannelId))}::uuid[],
      ${sql.param(candidates.map((row) => row.lastReadSeq))}::bigint[],
      ${sql.param(candidates.map((row) => row.targetId))}::text[]
    ) AS t(storage_id, after_seq, target_id)
    CROSS JOIN LATERAL (
      SELECT t.storage_id AS channel_id
      UNION
      SELECT t.target_id::uuid
      UNION
      SELECT s.local_channel_id
      FROM joint_channels AS j
      JOIN joint_channel_servers AS s ON s.joint_channel_id = j.id
      WHERE j.canonical_channel_id = t.storage_id AND j.status = 'active' AND s.status = 'active'
    ) AS ch
    CROSS JOIN LATERAL (
      SELECT scanned.seq, m.created_at
      FROM (
        SELECT mm.message_seq AS seq, mm.message_id
        FROM ${messageMentions} AS mm
        WHERE mm.target_type = 'agent'
          AND mm.target_id = ${agentId}::uuid
          AND mm.channel_id = ch.channel_id
          AND mm.message_seq > GREATEST(t.after_seq, w.floor_seq)
          AND (mm.notifiable_at_send OR mm.notified_at IS NOT NULL)
        ORDER BY mm.message_seq
        LIMIT ${AGENT_INBOX_WAITING_SCAN_ROWS}
      ) AS scanned
      INNER JOIN ${messages} AS m ON m.id = scanned.message_id
      WHERE m.sender_type = 'user' AND m.message_type = 'chat' AND m.deleted_at IS NULL
        AND ${window.inWindow}
      ORDER BY scanned.seq
      LIMIT 1
    ) AS f
  `));
}

function toIso(value: unknown): string {
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

/**
 * The waiting rows, the longest wait first, as groupAgentInboxRows orders
 * them. Ties (two waits in the same millisecond) go by target id, not by the
 * printed target (which is built later, from more reads): only which of two
 * equal waits is kept at a cap can differ from the printed order, never
 * whether a longer wait is kept.
 */
export function orderAgentInboxWaitingRows<T extends { targetId: string }>(rows: readonly T[], waiting: ReadonlyMap<string, AgentInboxWaiting>): T[] {
  return rows
    .filter((row) => waiting.has(row.targetId))
    .sort((a, b) => Date.parse(waiting.get(a.targetId)!.at) - Date.parse(waiting.get(b.targetId)!.at) || (a.targetId < b.targetId ? -1 : a.targetId > b.targetId ? 1 : 0));
}
