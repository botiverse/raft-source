// Open-card hint (flag `open_card_hint_v0`): the Server side. A person writes
// a chat message; if an agent that this message is already being delivered to
// has an open question card asked of that person, in this conversation or (for
// a message in a card's own thread) that card, the delivery carries the hint
// (shared openCardHint.ts: wire shape and wording). No delivery is added and
// no one is woken: the caller passes the recipients it already decided.
//
// Once per card: action_cards.open_card_hint_at, set by one guarded UPDATE
// right before the hint is put on the delivery. Two sends at once: one
// UPDATE wins the row, the other's delivery carries nothing for that card.
// A message that is not delivered to the asking agent never reaches this
// code with that agent among `recipientAgentIds`, so it uses up nothing.
//
// Statements, flag on, per chat message from a person with an agent recipient:
//   1. one probe of idx_action_cards_open_question_unhinted (open question
//      cards not hinted yet, by the person asked, then the asking agent), with
//      the card's message and agent joined by primary key. For almost every
//      message it returns nothing and that is all.
//   2. (a candidate, rare) per card, the place rule the withdraw runs
//      (questionCardHandledBy.ts): `--handled-by <this message>` is printed
//      only for a card that accepts it.
//   3. (a card to name) one UPDATE by primary key.
// Flag off: the flag answer comes from the per-process cache
// (featureFlagReadCache.ts), so a send adds no query at all.

import { sql } from "drizzle-orm";
import { OPEN_CARD_HINT_FEATURE_FLAG_KEY, OPEN_CARD_HINT_MAX_CARDS, type OpenCardHint } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { addTraceEvent } from "../tracing/semanticTrace";
import { agentIdHashAttrs, serverIdHashAttrs, traceIdentityHash } from "../tracing/traceIdentity";
import { cachedServerFlagAnswers } from "./featureFlagReadCache";
import { evaluateFeatureFlag } from "./featureFlagService";
import { isInQuestionCardHandledByPlace, questionCardHandledByPlace } from "./questionCardHandledBy";

/** How many candidate cards one message looks at (newest first). A person asked more than this here hears of the rest on a later message. */
export const OPEN_CARD_HINT_CANDIDATE_LIMIT = 30;

/** One per card whose line was put on a delivery: hashes and the asking agent's runtime, no text. */
export const OPEN_CARD_HINT_ATTACHED_EVENT = "open_card_hint.attached";

/**
 * Whether the flag is on for this server, through the per-process flag cache
 * (one query per server per TTL, none per send). An evaluation failure reads
 * as off and is not cached.
 */
export async function openCardHintEnabled(serverId: string | null | undefined): Promise<boolean> {
  if (!serverId) return false;
  try {
    const [enabled] = await cachedServerFlagAnswers([serverId], OPEN_CARD_HINT_FEATURE_FLAG_KEY, async () => [
      (await evaluateFeatureFlag({ key: OPEN_CARD_HINT_FEATURE_FLAG_KEY, serverId })).enabled === true,
    ]);
    return enabled === true;
  } catch (err) {
    console.error("[OpenCardHint] flag evaluation failed; reading it as off", serializeErrorForLog(err));
    return false;
  }
}

type Candidate = { id: string; message_id: string; agent_id: string; runtime: string | null };

/**
 * The open question cards, not hinted yet, that one of `recipientAgentIds`
 * asked of `senderUserId`, carried in `channelId` or (the message is in a
 * thread) being that thread's parent message. Newest first. Open as an answer
 * finds it: prepared, not frozen by a conversion, not past its time.
 */
async function readCandidates(input: {
  senderUserId: string;
  recipientAgentIds: readonly string[];
  channelId: string;
  threadParentMessageId: string | null;
}): Promise<Candidate[]> {
  const result = await getDb().execute<Candidate>(sql`
    SELECT c.id::text AS id, c.message_id::text AS message_id, c.requester_agent_id::text AS agent_id, a.runtime
    FROM action_cards c
    JOIN messages m ON m.id = c.message_id
    JOIN agents a ON a.id = c.requester_agent_id
    WHERE c.state = 'prepared' AND c.action_type = 'question:ask' AND c.open_card_hint_at IS NULL
      AND ((c.payload -> 'addressee') ->> 'userId') = ${input.senderUserId}
      AND c.requester_agent_id = ANY(${`{${input.recipientAgentIds.join(",")}}`}::uuid[])
      AND c.freeze_state IN ('ready', 'reconfirm_required')
      AND m.deleted_at IS NULL
      AND (m.channel_id = ${input.channelId}::uuid OR c.message_id = ${input.threadParentMessageId}::uuid)
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT ${OPEN_CARD_HINT_CANDIDATE_LIMIT}`);
  return result.rows;
}

/**
 * A person's chat message was stored with the flag on: which of the agents it
 * is being delivered to get the hint, and with what. `recipientAgentIds` are
 * the deliveries already decided; an agent not among them gets nothing and
 * none of its cards is marked. `senderHandle` is the sender's handle from
 * their own row, or null when they have no live one (the line then names
 * nobody). Never throws: on a failure no one gets a hint.
 */
export async function planOpenCardHints(input: {
  serverId: string;
  channelId: string;
  /** The message is in a thread: that thread's parent message. */
  threadParentMessageId: string | null;
  messageId: string;
  messageSeq: number;
  senderUserId: string;
  senderHandle: string | null;
  recipientAgentIds: readonly string[];
}): Promise<Map<string, OpenCardHint>> {
  const hints = new Map<string, OpenCardHint>();
  if (input.recipientAgentIds.length === 0) return hints;
  try {
    const candidates = await readCandidates(input);
    if (candidates.length === 0) return hints;
    // Only a card whose withdraw accepts this message as `--handled-by` (the withdraw's own rule of place).
    const byAgent = new Map<string, Candidate[]>();
    for (const card of candidates) {
      const place = await questionCardHandledByPlace(card.message_id, card.agent_id);
      if (typeof place === "string" || !isInQuestionCardHandledByPlace(place, { channelId: input.channelId, seq: input.messageSeq })) continue;
      byAgent.set(card.agent_id, [...(byAgent.get(card.agent_id) ?? []), card]);
    }
    for (const [agentId, cards] of byAgent) {
      const named = cards.slice(0, OPEN_CARD_HINT_MAX_CARDS);
      // Once per card, whatever sends run together: only a row this statement moved is named.
      const claimed = new Set((await getDb().execute<{ id: string }>(sql`
        UPDATE action_cards SET open_card_hint_at = now()
        WHERE id = ANY(${`{${named.map((card) => card.id).join(",")}}`}::uuid[])
          AND open_card_hint_at IS NULL AND state = 'prepared'
        RETURNING id::text AS id`)).rows.map((row) => row.id));
      const shown = named.filter((card) => claimed.has(card.id));
      if (shown.length === 0) continue;
      const more = cards.length - named.length;
      hints.set(agentId, {
        cards: shown.map((card) => card.message_id.slice(0, 8)),
        ...(input.senderHandle ? { asked: input.senderHandle } : {}),
        message: input.messageId.slice(0, 8),
        ...(more > 0 ? { more } : {}),
      });
      for (const card of shown) {
        const cardHash = traceIdentityHash("message_id_hash", card.message_id);
        const messageHash = traceIdentityHash("message_id_hash", input.messageId);
        addTraceEvent(OPEN_CARD_HINT_ATTACHED_EVENT, {
          ...serverIdHashAttrs(input.serverId),
          ...agentIdHashAttrs(agentId),
          ...(cardHash ? { card_message_id_hash: cardHash } : {}),
          ...(messageHash ? { message_id_hash: messageHash } : {}),
          runtime: card.runtime ?? "unknown",
          in_card_thread: input.threadParentMessageId === card.message_id,
        });
      }
    }
  } catch (err) {
    console.error("[OpenCardHint] plan failed; no hint on this message", serializeErrorForLog(err));
    addTraceEvent("open_card_hint.plan_failed", { ...serverIdHashAttrs(input.serverId) });
    hints.clear();
  }
  return hints;
}
