// Channel mute hint (#wg-ax:#51, flag `channel_mute_hint_v0`): the Server
// side. Decides which agents' delivery of a top-level channel message carries
// the hint (shared channelMuteHint.ts: schedule, wording, wire shape), keeps
// the count, and records what was shown and what the agent did after.
//
// Counting, with no scan of messages:
//   channel_last_posts.top_level_messages  C: the channel's top-level chat
//     messages from people and agents, +1 after each one is stored.
//   agent_channel_mute_hints.post_mark     P: C at the agent's last post in
//     the channel (top level, or in any of its threads or task conversations),
//     or at the last top-level message that @mentioned it personally.
//   count = C - P (this message included). Exact, at any size.
// The anchor when there is no row (never evaluated, or forgotten on a join,
// leave or unmute: channelMuteHintState.ts): the first top-level delivery
// evaluated for it (P = C - 1, so that delivery counts 1). Nothing is
// backfilled; messages sent while the flag was off are not counted.
//
// Posts this path did not see (sent while the flag was off, or through a path
// that does not reach broadcastAndDeliver) must not leave a false count: just
// before a hint would be shown, the agent's own recent posts since its row was
// last written are checked (agentsPostedInChannelSince); a post in the channel
// or under it, or more posts than the bounded look allows, starts the count
// again instead of showing it. This runs only where a hint would otherwise be
// shown (about 5 + n/160 times per agent x channel), never per message.
//
// Statements per top-level message, flag on (each on a primary key or index;
// worst case and plans in the DB review note):
//   1. upsert channel_last_posts by channel_id ... RETURNING the counter
//   2. (agent sender) upsert its agent_channel_mute_hints row by PK
//   3. one read of the recipients: admin role, App bot and hint row together
//   4. (first time for a pair) insert ... ON CONFLICT DO NOTHING
//   5. (a hint would show, rare) one own-posts check for all due agents,
//      then one reset upsert and one guarded update, each for all of them
// A thread reply by an agent: one upsert reading the counter in the statement.
// Flag off: the flag answer comes from the per-process cache
// (featureFlagReadCache.ts), so a send adds no query at all.

import { and, eq, sql } from "drizzle-orm";
import {
  CHANNEL_MUTE_HINT_FEATURE_FLAG_KEY,
  channelMuteHintThresholdIndex,
  decideChannelMuteHint,
  type ChannelMuteHintDecision,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agentChannelMuteHints, channelLastPosts } from "../db/schema";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { addTraceEvent } from "../tracing/semanticTrace";
import { agentIdHashAttrs, serverIdHashAttrs, traceIdentityHash } from "../tracing/traceIdentity";
import { cachedServerFlagAnswers } from "./featureFlagReadCache";
import { evaluateFeatureFlag } from "./featureFlagService";

/** Channel types a hint is for: regular channels (public and private). Not DMs, threads, tasks or joint channels. */
export const CHANNEL_MUTE_HINT_CHANNEL_TYPES: ReadonlySet<string> = new Set(["channel", "private"]);

/** How many of the agent's own latest posts the pre-show check looks at. More than this since its row was written: the count starts again. */
export const CHANNEL_MUTE_HINT_OWN_POST_LOOK = 500;

/**
 * Whether the flag is on for this server, through the per-process flag cache
 * (one query per server per TTL, none per send). An evaluation failure reads
 * as off and is not cached.
 */
export async function channelMuteHintEnabled(serverId: string | null | undefined): Promise<boolean> {
  if (!serverId) return false;
  try {
    const [enabled] = await cachedServerFlagAnswers([serverId], CHANNEL_MUTE_HINT_FEATURE_FLAG_KEY, async () => [
      (await evaluateFeatureFlag({ key: CHANNEL_MUTE_HINT_FEATURE_FLAG_KEY, serverId })).enabled === true,
    ]);
    return enabled === true;
  } catch (err) {
    console.error("[ChannelMuteHint] flag evaluation failed; reading it as off", serializeErrorForLog(err));
    return false;
  }
}

/** Whether a stored message counts as a top-level message for the hint: a chat message from a person or an agent. */
export function countsForChannelMuteHint(message: { senderType: string; messageType?: string | null }): boolean {
  return (message.senderType === "user" || message.senderType === "agent") && (message.messageType ?? "chat") === "chat";
}

function channelHashAttrs(channelId: string): { conversation_id_hash?: string } {
  const hash = traceIdentityHash("conversation_id_hash", channelId);
  return hash ? { conversation_id_hash: hash } : {};
}

function failed(event: string, channelId: string, err: unknown): void {
  console.error(`[ChannelMuteHint] ${event}`, serializeErrorForLog(err));
  addTraceEvent(`channel_mute_hint.${event}`, { ...channelHashAttrs(channelId) });
}

async function incrementTopLevelCounter(channelId: string, createdAt: Date): Promise<number> {
  // The row normally exists already (the messages_channel_last_post trigger
  // wrote it for this very post); the insert arm only covers a missing row,
  // with this post's time, which is what the trigger would have written.
  const [row] = await getDb()
    .insert(channelLastPosts)
    .values({ channelId, lastPostAt: createdAt, topLevelMessages: 1 })
    .onConflictDoUpdate({
      target: channelLastPosts.channelId,
      set: { topLevelMessages: sql`COALESCE(${channelLastPosts.topLevelMessages}, 0) + 1` },
    })
    .returning({ topLevelMessages: channelLastPosts.topLevelMessages });
  return row?.topLevelMessages ?? 0;
}

/** Several agents' starts move to `postMark` in one statement (same rules as markAgentPost). */
async function markAgentPosts(agentIds: readonly string[], channelId: string, postMark: number): Promise<void> {
  await getDb()
    .insert(agentChannelMuteHints)
    .values(agentIds.map((agentId) => ({ agentId, channelId, postMark, shownThreshold: null })))
    .onConflictDoUpdate({
      target: [agentChannelMuteHints.agentId, agentChannelMuteHints.channelId],
      set: {
        postMark: sql`GREATEST(${agentChannelMuteHints.postMark}, excluded.post_mark)`,
        shownThreshold: sql`CASE WHEN excluded.post_mark > ${agentChannelMuteHints.postMark} THEN NULL ELSE ${agentChannelMuteHints.shownThreshold} END`,
        updatedAt: sql`now()`,
      },
    });
}

/**
 * The agent's start moves to `postMark` (default: the channel's counter now,
 * read in the same statement). Only forward: a late or concurrent write never
 * moves it back, and the shown reminder clears only when it moves.
 */
async function markAgentPost(agentId: string, channelId: string, postMark?: number): Promise<void> {
  const mark = postMark ?? sql`COALESCE((SELECT ${channelLastPosts.topLevelMessages} FROM ${channelLastPosts} WHERE ${channelLastPosts.channelId} = ${channelId}), 0)`;
  await getDb()
    .insert(agentChannelMuteHints)
    .values({ agentId, channelId, postMark: mark, shownThreshold: null })
    .onConflictDoUpdate({
      target: [agentChannelMuteHints.agentId, agentChannelMuteHints.channelId],
      set: {
        postMark: sql`GREATEST(${agentChannelMuteHints.postMark}, excluded.post_mark)`,
        shownThreshold: sql`CASE WHEN excluded.post_mark > ${agentChannelMuteHints.postMark} THEN NULL ELSE ${agentChannelMuteHints.shownThreshold} END`,
        updatedAt: sql`now()`,
      },
    });
}

/**
 * For each due agent: whether it posted in the channel, or in a thread or task
 * conversation under it, after its `since`, among its latest
 * CHANNEL_MUTE_HINT_OWN_POST_LOOK posts anywhere (idx_messages_sender_created_at,
 * one bounded LATERAL per agent, all in one statement). More posts than that
 * since then reads as yes (unknown: start again rather than show a count that
 * may be false). Returns the agents that posted.
 */
async function agentsPostedInChannelSince(channelId: string, due: readonly { agentId: string; since: Date }[]): Promise<Set<string>> {
  if (due.length === 0) return new Set();
  const result = await getDb().execute<{ agent_id: string; n: number; posted: boolean | null }>(sql`
    SELECT d.agent_id, look.n, look.posted
    FROM unnest(${`{${due.map((entry) => entry.agentId).join(",")}}`}::text[],  -- messages.sender_id is text
                ${`{${due.map((entry) => `"${entry.since.toISOString()}"`).join(",")}}`}::timestamptz[]) AS d(agent_id, since)
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS n,
             bool_or(recent.channel_id = ${channelId}::uuid OR c.parent_channel_id = ${channelId}::uuid) AS posted
      FROM (
        SELECT m.channel_id FROM messages m
        WHERE m.sender_id = d.agent_id AND m.created_at > d.since
          AND m.sender_type = 'agent' AND m.message_type = 'chat'
        ORDER BY m.created_at DESC
        LIMIT ${CHANNEL_MUTE_HINT_OWN_POST_LOOK}
      ) recent
      LEFT JOIN channels c ON c.id = recent.channel_id
    ) look`);
  return new Set(result.rows
    .filter((row) => row.posted === true || (row.n ?? 0) >= CHANNEL_MUTE_HINT_OWN_POST_LOOK)
    .map((row) => row.agent_id));
}

/** One per planned top-level message: duration and how many agents were due, reset and shown. */
export const CHANNEL_MUTE_HINT_PLAN_EVENT = "channel_mute_hint.plan";

export type ChannelMuteHintRecipient = {
  agentId: string;
  /** This delivery @mentions the agent personally. */
  mentioned: boolean;
};

type RecipientState = {
  agent_id: string;
  is_admin: boolean;
  is_app_bot: boolean;
  has_row: boolean;
  post_mark: string | number | null;
  shown_threshold: number | null;
  updated_at: string | Date | null;
};

/**
 * A top-level chat message was stored in a regular channel with the flag on:
 * count it, move the sending agent's start to it (its own post resets its
 * count), and decide whose delivery carries the hint. `recipients` are the
 * channel's members the message is delivered to, already without the sender
 * and the agents that muted the channel. Admins of the channel get none.
 * Never throws: on a failure no one gets a hint.
 */
export async function planChannelMuteHints(input: {
  serverId: string;
  channelId: string;
  createdAt: Date;
  senderAgentId: string | null;
  recipients: readonly ChannelMuteHintRecipient[];
}): Promise<Map<string, ChannelMuteHintDecision>> {
  const decided = new Map<string, ChannelMuteHintDecision>();
  const startedAt = performance.now();
  let dueCount = 0;
  let resetCount = 0;
  let planFailed = false;
  try {
    const counter = await incrementTopLevelCounter(input.channelId, input.createdAt);
    if (input.senderAgentId) await markAgentPost(input.senderAgentId, input.channelId, counter);
    if (input.recipients.length === 0) return decided;
    const db = getDb();
    const recipientIds = [...new Set(input.recipients.map((recipient) => recipient.agentId))];
    // One statement for all three: the admin role (channel_agents PK), whether an App runs the
    // agent (agents PK), and the hint row (PK), per recipient.
    const states = (await db.execute<RecipientState>(sql`
      SELECT r.agent_id::text AS agent_id,
             COALESCE(ca.role = 'admin', false) AS is_admin,
             COALESCE(a.managed_by_app_install_id IS NOT NULL, false) AS is_app_bot,
             (h.agent_id IS NOT NULL) AS has_row,
             h.post_mark, h.shown_threshold, h.updated_at
      FROM unnest(${`{${recipientIds.join(",")}}`}::uuid[]) AS r(agent_id)
      LEFT JOIN channel_agents ca ON ca.channel_id = ${input.channelId}::uuid AND ca.agent_id = r.agent_id
      LEFT JOIN agents a ON a.id = r.agent_id
      LEFT JOIN agent_channel_mute_hints h ON h.channel_id = ${input.channelId}::uuid AND h.agent_id = r.agent_id`)).rows;
    // An App's bot agent (Stamp's, say) runs no model that reads the line, so it is never hinted (#wg-ax:#51).
    const eligible = states.filter((state) => !state.is_admin && !state.is_app_bot);
    const missing = eligible.filter((state) => !state.has_row).map((state) => state.agent_id);
    if (missing.length > 0) {
      // First evaluation for these pairs: the count starts at this delivery (1, below every threshold).
      await db.insert(agentChannelMuteHints)
        .values(missing.map((agentId) => ({ agentId, channelId: input.channelId, postMark: counter - 1, shownThreshold: null })))
        .onConflictDoNothing();
    }
    const mentioned = new Set(input.recipients.filter((recipient) => recipient.mentioned).map((recipient) => recipient.agentId));
    // Being addressed is as clear a sign as posting that the channel is for this agent: a
    // delivery that @mentions it personally starts its count again (#wg-ax:#51, the week
    // read: agents @mentioned every few messages were hinted and muted). One statement
    // for all of them, only for a message that mentions an agent.
    const addressed = eligible.filter((state) => mentioned.has(state.agent_id)).map((state) => state.agent_id);
    if (addressed.length > 0) await markAgentPosts(addressed, input.channelId, counter);
    const due: { state: RecipientState; postMark: number; decision: ChannelMuteHintDecision }[] = [];
    for (const state of eligible) {
      if (mentioned.has(state.agent_id)) continue;
      if (!state.has_row || state.post_mark === null || state.updated_at === null) continue;
      const postMark = Number(state.post_mark);
      const decision = decideChannelMuteHint({
        count: counter - postMark,
        lastShownThreshold: state.shown_threshold,
        mentioned: false,
      });
      if (decision) due.push({ state, postMark, decision });
    }
    // Agents in a channel often start counting at the same message and reach a
    // threshold together: every per-agent step below is one statement for all of them.
    dueCount = due.length;
    if (due.length === 0) return decided;
    const posted = await agentsPostedInChannelSince(
      input.channelId,
      due.map((entry) => ({ agentId: entry.state.agent_id, since: new Date(entry.state.updated_at!) })),
    );
    resetCount = posted.size;
    if (posted.size > 0) {
      // A post this path did not count: start again from this message instead of showing a false count.
      await markAgentPosts([...posted], input.channelId, counter);
      for (const agentId of posted) {
        addTraceEvent("channel_mute_hint.reset_unseen_post", { ...agentIdHashAttrs(agentId), ...channelHashAttrs(input.channelId) });
      }
    }
    const toShow = due.filter((entry) => !posted.has(entry.state.agent_id));
    if (toShow.length === 0) return decided;
    // Guarded by the values each decision read: a post or another delivery in between wins, and the hint is not doubled.
    const claimed = await db.execute<{ agent_id: string }>(sql`
      UPDATE agent_channel_mute_hints h
      SET shown_threshold = d.threshold, updated_at = now()
      FROM unnest(${`{${toShow.map((entry) => entry.state.agent_id).join(",")}}`}::uuid[],
                  ${`{${toShow.map((entry) => entry.postMark).join(",")}}`}::bigint[],
                  ${`{${toShow.map((entry) => entry.state.shown_threshold ?? "NULL").join(",")}}`}::int[],
                  ${`{${toShow.map((entry) => entry.decision.threshold).join(",")}}`}::int[]) AS d(agent_id, post_mark, old_threshold, threshold)
      WHERE h.agent_id = d.agent_id AND h.channel_id = ${input.channelId}::uuid
        AND h.post_mark = d.post_mark AND h.shown_threshold IS NOT DISTINCT FROM d.old_threshold
      RETURNING h.agent_id::text AS agent_id`);
    const claimedIds = new Set(claimed.rows.map((row) => row.agent_id));
    for (const { state, decision } of toShow) {
      if (!claimedIds.has(state.agent_id)) continue;
      decided.set(state.agent_id, decision);
      addTraceEvent("channel_mute_hint.shown", {
        ...serverIdHashAttrs(input.serverId),
        ...agentIdHashAttrs(state.agent_id),
        ...channelHashAttrs(input.channelId),
        count: decision.count,
        threshold: decision.threshold,
        threshold_index: decision.thresholdIndex,
        next_in: decision.nextIn,
      });
    }
  } catch (err) {
    planFailed = true;
    failed("plan_failed", input.channelId, err);
  } finally {
    // The cost on the send path, per top-level message: what the first-server week reads.
    addTraceEvent(CHANNEL_MUTE_HINT_PLAN_EVENT, {
      ...serverIdHashAttrs(input.serverId),
      ...channelHashAttrs(input.channelId),
      duration_ms: Math.round(performance.now() - startedAt),
      recipients: input.recipients.length,
      due_agents: dueCount,
      reset_agents: resetCount,
      shown_agents: decided.size,
      failed: planFailed,
    });
  }
  return decided;
}

/**
 * An agent posted in a thread or task conversation of a regular channel, flag
 * on: its count in the parent channel starts again. Never throws.
 */
export async function recordChannelMuteHintThreadPost(input: { agentId: string; parentChannelId: string }): Promise<void> {
  try {
    await markAgentPost(input.agentId, input.parentChannelId);
  } catch (err) {
    failed("post_mark_failed", input.parentChannelId, err);
  }
}

/**
 * An agent muted a channel (`raft channel mute`): record whether it had been
 * shown the hint since its last post there, and where its count stood, so the
 * rollout can tell whether the hint led to a mute. Counts and hashes only.
 * Reads one row by primary key; nothing when the pair was never evaluated.
 * Never throws.
 */
export async function recordChannelMutedAfterHint(input: { serverId: string; agentId: string; channelId: string }): Promise<void> {
  try {
    const [row] = await getDb()
      .select({ postMark: agentChannelMuteHints.postMark, shownThreshold: agentChannelMuteHints.shownThreshold, counter: channelLastPosts.topLevelMessages })
      .from(agentChannelMuteHints)
      .leftJoin(channelLastPosts, eq(channelLastPosts.channelId, agentChannelMuteHints.channelId))
      .where(and(eq(agentChannelMuteHints.agentId, input.agentId), eq(agentChannelMuteHints.channelId, input.channelId)));
    if (!row) return;
    addTraceEvent("channel_mute_hint.channel_muted", {
      ...serverIdHashAttrs(input.serverId),
      ...agentIdHashAttrs(input.agentId),
      ...channelHashAttrs(input.channelId),
      hint_shown: row.shownThreshold !== null,
      count: Math.max(0, (row.counter ?? 0) - row.postMark),
      ...(row.shownThreshold !== null ? { threshold: row.shownThreshold, threshold_index: channelMuteHintThresholdIndex(row.shownThreshold) } : {}),
    });
  } catch (err) {
    failed("mute_telemetry_failed", input.channelId, err);
  }
}
