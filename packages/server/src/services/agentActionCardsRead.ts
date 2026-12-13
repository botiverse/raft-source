// `raft action list` and `raft action view` (#wg-ax:#56): an agent reads its
// own action cards. Every query is scoped to cards this agent prepared on this
// server (action_cards.requester_agent_id and server_id), and a short id is
// matched only inside that scope, so another agent's card is never matched:
// it and a card that does not exist are the same 404. A card leaves here only
// as the agent reads it (servedActionCardMetadata, then
// withoutAgentHiddenActionCardSpec); where the agent can no longer read the
// card's conversation it is still listed (and can be withdrawn), but view
// says only its state word.

import { and, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import {
  ACTION_CARD_EXPIRY_EXEMPT_TYPES,
  ACTION_CARD_EXPIRY_MS,
  isPlainEndableCardType,
  looksLikeUuid,
  RAFT_HINTS,
  type AgentApiActionListResponse,
  type AgentApiActionViewResponse,
  type StoredActionCardAction,
  type ActionCardResult,
  type ServerId,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { actionCards, agentMigrationBatches, messages } from "../db/schema";
import { RefusalError } from "../lib/refusal";
import { agentActionCardStatus, AGENT_OPEN_ACTION_CARD_STATES } from "./actionCardAgentStatus";
import { servedActionCardMetadata } from "./actionCardExpiry";
import { describeActionCardResult, WITHDRAWABLE_CARD_TYPES } from "./actionCardsService";
import { withoutAgentHiddenActionCardSpec, withStoredActionCardSpec } from "./actionCardPresentation";
import { renderRelatedTargets, resolveRelatedConversationForAgent } from "./agentInboxItems";
import * as channelService from "./channelService";
import { canView, localConversationIds } from "./visibilityService";

export const AGENT_ACTION_CARD_LIST_LIMIT = 20;

/** How many reads of limit + 1 rows one page may take while it skips cards that ended. */
const MAX_LIST_BATCHES = 5;


type CardRef = { kind: "uuid"; id: string } | { kind: "prefix"; prefix: string };

/**
 * What a card reference names: a whole message id, or the first 8 to 32 hex
 * digits of one (hyphens or not, compared without them). Null for anything
 * else. The rule `raft action withdraw` uses (withdrawQuestionCard).
 */
export function parseActionCardRef(messageRef: string): CardRef | null {
  const ref = messageRef.trim().toLowerCase();
  if (looksLikeUuid(ref)) return { kind: "uuid", id: ref };
  const prefix = ref.replace(/-/g, "");
  return /^[0-9a-f]{8,32}$/.test(prefix) && /^[0-9a-f-]+$/.test(ref) ? { kind: "prefix", prefix } : null;
}

function notFound(): RefusalError {
  return new RefusalError(404, {
    code: "NOT_FOUND",
    error: "You have no action card with that message id on this server: pass the id of one of your own cards.",
    next: RAFT_HINTS.actionList(),
  });
}

/** This agent's cards on this server only: the scope every read here keeps. */
function ownScope(serverId: string, agentId: string): SQL {
  return and(eq(actionCards.requesterAgentId, agentId), eq(actionCards.serverId, serverId))!;
}

const cardColumns = {
  messageId: actionCards.messageId,
  actionType: actionCards.actionType,
  createdAt: actionCards.createdAt,
  requesterUserId: actionCards.requesterUserId,
  serverId: actionCards.serverId,
  channelId: messages.channelId,
  actionMetadata: messages.actionMetadata,
};

type CardRow = { messageId: string; actionType: string; createdAt: Date; requesterUserId: string | null; serverId: string; channelId: string; actionMetadata: unknown };

/** The one card of this agent's that `messageRef` names: 404 for none (or another agent's), 409 for a prefix of two. */
async function resolveOwnCard(serverId: string, agentId: string, messageRef: string): Promise<CardRow> {
  const ref = parseActionCardRef(messageRef);
  if (!ref) throw notFound();
  const match = ref.kind === "uuid"
    ? eq(actionCards.messageId, ref.id)
    : sql`replace(${actionCards.messageId}::text, '-', '') like ${`${ref.prefix}%`}`;
  const rows = await getDb().select(cardColumns).from(actionCards)
    .innerJoin(messages, eq(messages.id, actionCards.messageId))
    .where(and(ownScope(serverId, agentId), match))
    .limit(2);
  if (rows.length > 1) {
    throw new RefusalError(409, {
      code: "AMBIGUOUS_MESSAGE_ID",
      error: `More than one of your action cards has a message id starting with ${messageRef.trim().toLowerCase()}: pass more of its id, or all of it.`,
      next: RAFT_HINTS.actionList(),
    });
  }
  const [row] = rows;
  if (!row) throw notFound();
  return row as CardRow;
}

/** The card as this agent reads it: as clients are served it (its deadline, a 30-day card past it expired), then the agent's projection. */
function agentMetadataOf(row: CardRow): Record<string, unknown> | null {
  const stored = row.actionMetadata;
  if (!stored || typeof stored !== "object" || (stored as { kind?: unknown }).kind !== "action-card") return null;
  const served = servedActionCardMetadata(
    withStoredActionCardSpec({ ...(stored as Record<string, unknown>), sourceServerId: row.serverId }),
    { createdAt: row.createdAt, requesterUserId: row.requesterUserId },
  );
  return withoutAgentHiddenActionCardSpec(served) as Record<string, unknown>;
}

/**
 * The cards of these that `raft action withdraw` takes (withdrawQuestionCard):
 * a question or request card by its type; a plain card while it is prepared; a batch migration card only while
 * its batch is pending, i.e. before anyone confirmed it and while it has not
 * been withdrawn or expired (withdrawAgentMigrationBatch). The batch row, not
 * the card, says so: the card is redrawn after the batch moves on, and not at
 * all while it is frozen. (Withdrawing one again only answers that it already
 * was; that is not counted, as nothing is left to take back.)
 */
async function withdrawableCards(serverId: string, rows: readonly Pick<CardRow, "messageId" | "actionType" | "actionMetadata">[]): Promise<Set<string>> {
  const types: readonly string[] = WITHDRAWABLE_CARD_TYPES;
  // A plain card (PLAIN_ENDABLE_CARD_TYPES) only while nobody has acted on it: once it ran or ended there is nothing to take back.
  const open = (row: Pick<CardRow, "actionType" | "actionMetadata">) => !isPlainEndableCardType(row.actionType)
    || (row.actionMetadata as { state?: unknown } | null)?.state === "prepared";
  const out = new Set(rows.filter((row) => types.includes(row.actionType) && row.actionType !== "agent:migrate_batch" && open(row)).map((row) => row.messageId));
  const batchCards = rows.filter((row) => row.actionType === "agent:migrate_batch").map((row) => row.messageId);
  if (batchCards.length === 0) return out;
  const pending = await getDb().select({ cardMessageId: agentMigrationBatches.cardMessageId }).from(agentMigrationBatches)
    .where(and(
      eq(agentMigrationBatches.serverId, serverId),
      inArray(agentMigrationBatches.cardMessageId, batchCards),
      eq(agentMigrationBatches.state, "pending"),
    ));
  for (const { cardMessageId } of pending) out.add(cardMessageId);
  return out;
}

/**
 * Past its deadline (a 30-day card, or an exempt type's own `expiresAt` the sweep has not reached yet). Never a
 * question card: its expiry is soft (#triage:#763), so past it it is still open, answerable and withdrawable.
 */
function pastDeadline(metadata: Record<string, unknown>, now: number): boolean {
  if ((metadata.action as { type?: unknown } | undefined)?.type === "question:ask") return false;
  const own = typeof metadata.expiresAt === "string"
    ? metadata.expiresAt
    : typeof (metadata.action as { expiresAt?: unknown } | undefined)?.expiresAt === "string"
      ? (metadata.action as { expiresAt: string }).expiresAt
      : null;
  return own !== null && Number.isFinite(Date.parse(own)) && now > Date.parse(own);
}

/**
 * How the agent addresses each carrier's conversation, for the ones it can
 * still read: named as the agent opens it (renderRelatedTargets: a thread
 * `<parent>:<msg8>`, a shared channel by this server's projection), and
 * visible to it now (canView on that conversation). Absent otherwise.
 */
async function readableConversations(serverId: string, agentId: string, carrierIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(carrierIds)];
  if (ids.length === 0) return new Map();
  const [refs, localOf] = await Promise.all([
    renderRelatedTargets(serverId, agentId, ids),
    localConversationIds(serverId as ServerId, ids),
  ]);
  const named = ids.filter((id) => refs.has(id) && localOf.has(id));
  const visible = await canView({ type: "agent", id: agentId, serverId: serverId as ServerId }, named.map((id) => ({ kind: "conversation" as const, channelId: localOf.get(id)! })));
  return new Map(named.filter((_, index) => visible[index]).map((id) => [id, refs.get(id)!]));
}

/** The carrier channels a target names: the agent's own conversation, and the canonical storage a shared one keeps its messages in. */
async function targetCarrierIds(serverId: string, agentId: string, target: string): Promise<string[]> {
  const channelId = await resolveRelatedConversationForAgent(serverId, agentId, target);
  if (!channelId) {
    throw new RefusalError(404, {
      code: "TARGET_NOT_FOUND",
      error: `No conversation you can read is named ${target}: name it as you would to read it, or list all your open cards.`,
      next: RAFT_HINTS.actionList(),
    });
  }
  const storage = await channelService.getMessageStorageChannelIdWithExecutor(getDb(), channelId);
  return [...new Set([channelId, storage])];
}

/**
 * The agent's open cards on this server, newest first: not ended (the row
 * still `prepared`, which a freeze and a reconfirm keep), not past their
 * deadline (as a read serves them). `before` is the last card of the page
 * before (its id or a prefix, among the agent's own); `target` keeps one
 * conversation's.
 */
export async function listAgentActionCards(args: {
  serverId: string;
  agentId: string;
  target?: string;
  before?: string;
  limit?: number;
  now?: number;
}): Promise<AgentApiActionListResponse> {
  const limit = args.limit ?? AGENT_ACTION_CARD_LIST_LIMIT;
  const now = args.now ?? Date.now();
  const conditions: SQL[] = [
    ownScope(args.serverId, args.agentId),
    eq(actionCards.state, "prepared"),
    // Not past its deadline, as servedActionCardMetadata reads one: 30 days for most types, an exempt type's own
    // expiresAt; a question card past its own is still open (soft expiry, #triage:#763).
    or(
      and(sql`${actionCards.actionType} not in (${sql.join(ACTION_CARD_EXPIRY_EXEMPT_TYPES.map((type) => sql`${type}`), sql`, `)})`,
        sql`${actionCards.createdAt} > ${new Date(now - ACTION_CARD_EXPIRY_MS).toISOString()}::timestamptz`),
      eq(actionCards.actionType, "question:ask"),
      and(inArray(actionCards.actionType, [...ACTION_CARD_EXPIRY_EXEMPT_TYPES]),
        sql`(${actionCards.payload} ->> 'expiresAt' is null or (${actionCards.payload} ->> 'expiresAt')::timestamptz > ${new Date(now).toISOString()}::timestamptz)`),
    )!,
  ];
  if (args.target) conditions.push(inArray(messages.channelId, await targetCarrierIds(args.serverId, args.agentId, args.target)));
  // The page goes on after its cursor card: compared in SQL with that card's own row, so a created_at finer than
  // a JS Date (microseconds; cards made in one transaction share one) never skips or repeats a card.
  const after = (messageId: string): SQL => sql`(${actionCards.createdAt}, ${actionCards.messageId}) < (
    select cursor.created_at, cursor.message_id from ${actionCards} cursor
     where cursor.message_id = ${messageId}::uuid and cursor.requester_agent_id = ${args.agentId}::uuid and cursor.server_id = ${args.serverId}::uuid)`;
  let cursor = args.before ? (await resolveOwnCard(args.serverId, args.agentId, args.before)).messageId : null;
  const cards: AgentApiActionListResponse["cards"] = [];
  // The last row looked at, and whether rows remain after it. A row the agent no longer reads as open is skipped,
  // so the page reads on until it is full or the rows run out (at most MAX_LIST_BATCHES reads: then More: goes on).
  let lastSeen: string | null = null;
  let more = false;
  for (let batch = 0; batch < MAX_LIST_BATCHES && !more; batch++) {
    const rows = await getDb().select(cardColumns).from(actionCards)
      .innerJoin(messages, eq(messages.id, actionCards.messageId))
      .where(and(...conditions, ...(cursor ? [after(cursor)] : [])))
      .orderBy(desc(actionCards.createdAt), desc(actionCards.messageId))
      .limit(limit + 1) as CardRow[];
    const refs = await readableConversations(args.serverId, args.agentId, rows.map((row) => row.channelId));
    const withdrawable = await withdrawableCards(args.serverId, rows);
    for (const row of rows) {
      if (cards.length === limit) {
        more = true;
        break;
      }
      lastSeen = row.messageId;
      const metadata = agentMetadataOf(row);
      const status = metadata ? agentActionCardStatus(metadata) : null;
      // Ended as the agent reads it (a 30-day card past it is served expired), or past an exempt type's own deadline: not open.
      if (!metadata || !status?.open || !AGENT_OPEN_ACTION_CARD_STATES.includes(metadata.state as never) || pastDeadline(metadata, now)) continue;
      const conversation = refs.get(row.channelId) ?? null;
      cards.push({
        messageId: row.messageId,
        shortId: row.messageId.slice(0, 8),
        type: row.actionType,
        conversation,
        state: status.state,
        // Whom it waits on only where the agent can still read the conversation.
        ...(conversation ? { waitsOn: status.waitsOn } : {}),
        createdAt: row.createdAt.toISOString(),
        withdrawable: withdrawable.has(row.messageId),
      });
    }
    if (more || rows.length <= limit) break;
    cursor = lastSeen;
    // The read budget ran out with rows left: the next page goes on from here.
    if (batch === MAX_LIST_BATCHES - 1) more = true;
  }
  return { cards, ...(more && lastSeen ? { nextBefore: lastSeen } : {}) };
}

/**
 * One of the agent's own cards: its type, where it is, its state and how it
 * ended, its answers (in its metadata) or result, all as the agent reads it.
 * Where the agent can no longer read its conversation: its state word only.
 */
export async function viewAgentActionCard(args: {
  serverId: string;
  agentId: string;
  messageRef: string;
  now?: number;
}): Promise<AgentApiActionViewResponse> {
  const row = await resolveOwnCard(args.serverId, args.agentId, args.messageRef);
  const metadata = agentMetadataOf(row);
  const status = metadata ? agentActionCardStatus(metadata) : null;
  if (!metadata || !status) throw notFound();
  const now = args.now ?? Date.now();
  // An exempt type past its own deadline that the sweep has not ended yet reads as expired.
  const open = status.open && !pastDeadline(metadata, now);
  const state = status.open && !open ? "expired" : status.state;
  const base = {
    messageId: row.messageId,
    shortId: row.messageId.slice(0, 8),
    state,
    open,
    withdrawable: (await withdrawableCards(args.serverId, [row])).has(row.messageId),
  };
  const conversation = (await readableConversations(args.serverId, args.agentId, [row.channelId])).get(row.channelId) ?? null;
  if (!conversation) return { ...base, readable: false };
  const result = metadata.result && typeof metadata.result === "object" && metadata.state === "executed" && row.actionType !== "question:ask" && row.actionType !== "request:prepare"
    ? describedResult(metadata.result as ActionCardResult, metadata.action as StoredActionCardAction)
    : null;
  return {
    ...base,
    readable: true,
    type: row.actionType,
    conversation,
    sentence: status.open && !open ? "Nobody acted on it before it expired." : status.sentence,
    waitsOn: open ? status.waitsOn : null,
    createdAt: row.createdAt.toISOString(),
    endedAt: open ? null : status.endedAt,
    endedBy: open ? null : status.endedBy,
    result,
    metadata: metadata as AgentApiActionViewResponse["metadata"],
  };
}

/** What a card that ran did, in the words of its result reply. */
function describedResult(result: ActionCardResult, action: StoredActionCardAction): string | null {
  try {
    return describeActionCardResult(result, action);
  } catch (err) {
    // A result this version can't describe (an older row): the view goes out without its sentence.
    console.warn("[action-cards] could not describe a card's result for its agent", err instanceof Error ? err.message : err);
    return null;
  }
}
