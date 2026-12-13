// "To answer" (待回答, #triage:#654; shared toAnswer.ts, docs/contracts/to-answer.md):
// the open question and request cards waiting on one person in one Server.
//
// Who may read a card here is decided by the rules every read of it already
// runs, in their order (readExternalInviteCardAddresses does the same for one
// card): canView on the reader's own conversation for the card's carrier
// (personLocalConversationId: a Joint Channel's projection), the Server's
// history window, then the card's own authority (assertActionCardWritableByUser's
// rules, for a page at once by filterActionCardsWritableByUser: it may operate
// cards there, a Guest answers no question card, a card asked of someone else
// is theirs, the reader did not send it). The candidate query
// only narrows what those checks look at; it never admits a card on its own.
// Nothing returned carries an answer or a value submitted through a form.

import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  isQuestionAskConfirm,
  parseActionCardSpec,
  TO_ANSWER_LIST_FEATURE_FLAG_KEY,
  TO_ANSWER_LIST_LIMIT,
  TO_ANSWER_TEXT_MAX,
  type PreparedRequestAction,
  type QuestionAskAction,
  type ServerId,
  type ToAnswerConversation,
  type ToAnswerItem,
  type ToAnswerListResponse,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { actionCards, agents, channels, jointChannels, jointChannelServers, messages, users } from "../db/schema";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { servedActionCardMetadata } from "./actionCardExpiry";
import { withStoredActionCardSpec } from "./actionCardPresentation";
import { filterActionCardsWritableByUser } from "./actionCardsService";
import { cachedServerFlagAnswers } from "./featureFlagReadCache";
import { evaluateFeatureFlag } from "./featureFlagService";
import { getServerHistoryWindowForRead } from "./historyWindow";
import { listActiveJointThreadProjectionsForThreads } from "./channelService";
import { personLocalConversationIds } from "./messageResourceAccess";
import { canView } from "./visibilityService";

/** The card types the list holds (v1: no admin cards). */
export const TO_ANSWER_ACTION_TYPES = ["question:ask", "request:prepare"] as const;

/** Candidates read per page, newest first. */
const TO_ANSWER_CANDIDATE_PAGE = 200;

/** Pages one read may take: past them (1000 candidates) the list and its count stop, and say so (`capped`). */
const TO_ANSWER_MAX_PAGES = 5;

/** Whether `to_answer_list` is on for the Server. Off on any evaluation failure. Outside any transaction. */
export async function toAnswerListEnabled(serverId: string): Promise<boolean> {
  try {
    const [enabled] = await cachedServerFlagAnswers([serverId], TO_ANSWER_LIST_FEATURE_FLAG_KEY, async () => [
      (await evaluateFeatureFlag({ key: TO_ANSWER_LIST_FEATURE_FLAG_KEY, serverId })).enabled === true,
    ]);
    return enabled === true;
  } catch (err) {
    console.error("[ToAnswer] flag evaluation failed; reading it as off", serializeErrorForLog(err));
    return false;
  }
}

export type Candidate = {
  messageId: string;
  /** action_cards.server_id: the card's target server (its authority is checked there). */
  serverId: string;
  actionType: string;
  payload: unknown;
  requesterAgentId: string | null;
  requesterUserId: string | null;
  createdAt: Date;
  actionMetadata: unknown;
  carrier: { id: string; serverId: string; type: string };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Asked of `userId` by name, or of anyone (a question card's stored `addressee`). */
function addresseeOf(payload: unknown, userId: string): "you" | "anyone" | null {
  const addressee = isRecord(payload) ? payload.addressee : undefined;
  if (!isRecord(addressee)) return null;
  if (addressee.kind === "user") return addressee.userId === userId ? "you" : null;
  return addressee.kind === "anyone" ? "anyone" : null;
}

/**
 * The open cards of the two types, asked of the reader or of anyone, not sent
 * by them, whose carrier the reader's Server holds (its own conversation, or
 * its active projection of a Joint one), inside the history window. A superset:
 * the checks in listToAnswer decide.
 */
export async function readToAnswerCandidates(serverId: string, userId: string, cutoff: Date | undefined, after: Candidate | null): Promise<Candidate[]> {
  const rows = await getDb()
    .select({
      messageId: actionCards.messageId,
      serverId: actionCards.serverId,
      actionType: actionCards.actionType,
      payload: actionCards.payload,
      requesterAgentId: actionCards.requesterAgentId,
      requesterUserId: actionCards.requesterUserId,
      createdAt: actionCards.createdAt,
      actionMetadata: messages.actionMetadata,
      carrierId: channels.id,
      carrierServerId: channels.serverId,
      carrierType: channels.type,
    })
    .from(actionCards)
    .innerJoin(messages, eq(messages.id, actionCards.messageId))
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .leftJoin(jointChannels, and(eq(jointChannels.canonicalChannelId, messages.channelId), eq(jointChannels.status, "active")))
    .leftJoin(jointChannelServers, and(
      eq(jointChannelServers.jointChannelId, jointChannels.id),
      eq(jointChannelServers.serverId, serverId),
      eq(jointChannelServers.status, "active"),
    ))
    .where(and(
      // Bounded to the server (Tenny, #triage:#654), a superset only (it never decides): its own cards
      // (idx_action_cards_server_state), the open cards of every Joint Channel it has a projection of, whatever
      // that projection's or the joint's status (a thread's own projection may be active while its root's is
      // not: the carrier condition below decides that), by their root (the joint's canonical
      // channel, a thread's too; idx_action_cards_prepared_root_channel), and the open cards whose root hint is
      // NULL (a conversion cleared it, or it predates the column; idx_action_cards_prepared_unknown_root, a
      // small set), which the carrier condition below and the per-card checks then decide.
      sql`${actionCards.id} IN (
        SELECT own.id FROM ${actionCards} own WHERE own.server_id = ${serverId}::uuid AND own.state = 'prepared'
        UNION ALL
        SELECT shared.id FROM ${actionCards} shared
         WHERE shared.state = 'prepared'
           AND shared.root_channel_id IN (
             SELECT joint.canonical_channel_id FROM ${jointChannelServers} projection
               JOIN ${jointChannels} joint ON joint.id = projection.joint_channel_id
              WHERE projection.server_id = ${serverId}::uuid)
        UNION ALL
        SELECT unknown.id FROM ${actionCards} unknown WHERE unknown.state = 'prepared' AND unknown.root_channel_id IS NULL)`,
      sql`(${channels.serverId} = ${serverId} OR ${jointChannelServers.serverId} = ${serverId})`,
      eq(actionCards.state, "prepared"),
      sql`${actionCards.freezeState} <> 'frozen'`,
      inArray(actionCards.actionType, [...TO_ANSWER_ACTION_TYPES]),
      or(
        sql`${actionCards.payload} -> 'addressee' ->> 'userId' = ${userId}`,
        sql`${actionCards.payload} -> 'addressee' ->> 'kind' = 'anyone'`,
      ),
      sql`${actionCards.requesterUserId} IS DISTINCT FROM ${userId}::uuid`,
      isNull(messages.deletedAt),
      isNull(channels.deletedAt),
      ...(cutoff ? [sql`${messages.createdAt} > ${cutoff.toISOString()}::timestamptz`] : []),
      // The next page goes on after the last card of the one before, compared in SQL with that card's own row
      // (a created_at finer than a JS Date never skips or repeats a card).
      ...(after ? [sql`(${actionCards.createdAt}, ${actionCards.messageId}) < (
        select cursor.created_at, cursor.message_id from ${actionCards} cursor where cursor.message_id = ${after.messageId}::uuid)`] : []),
    ))
    .orderBy(desc(actionCards.createdAt), desc(actionCards.messageId))
    .limit(TO_ANSWER_CANDIDATE_PAGE);
  return rows.map(({ carrierId, carrierServerId, carrierType, ...row }) => ({ ...row, carrier: { id: carrierId, serverId: carrierServerId, type: carrierType } }));
}

/**
 * The served card when it still waits: state `prepared` as a read serves it (its deadline applied), and that deadline
 * not passed, but a question card's: its expiry is soft (#triage:#763), so past it it still waits to be answered.
 */
function openCard(candidate: Candidate, now: number): { expiresAt: string | null } | null {
  const served = servedActionCardMetadata(candidate.actionMetadata, { createdAt: candidate.createdAt, requesterUserId: candidate.requesterUserId }, now);
  if (!isRecord(served) || served.kind !== "action-card" || served.state !== "prepared") return null;
  const expiresAt = typeof served.expiresAt === "string" && Number.isFinite(Date.parse(served.expiresAt)) ? served.expiresAt : null;
  const soft = isRecord(served.action) && served.action.type === "question:ask";
  if (expiresAt !== null && !soft && now > Date.parse(expiresAt)) return null;
  return { expiresAt };
}

/**
 * The cards the reader may answer: each card's own authority, read only (no
 * lock), for the whole page at once (filterActionCardsWritableByUser:
 * assertActionCardWritableByUser's rules set-wise, a refusal leaves the card out).
 */
async function filterAnswerable(rows: Array<Candidate>, serverId: string, userId: string): Promise<Set<string>> {
  return filterActionCardsWritableByUser(rows, { serverId, userId });
}

/**
 * The reader's conversations by id, with a thread's or task's parent. A Joint
 * thread's or task's local face names no parent of its own (its parent lives
 * in the projection): it takes the projection's local parent channel and, for
 * a thread, the canonical parent message (one message, read on every Server).
 */
async function conversationsOf(localIds: readonly string[], serverId: string): Promise<Map<string, ToAnswerConversation>> {
  const ids = [...new Set(localIds)];
  if (ids.length === 0) return new Map();
  const db = getDb();
  const rows = await db.select({ id: channels.id, type: channels.type, name: channels.name, parentChannelId: channels.parentChannelId, parentMessageId: channels.parentMessageId })
    .from(channels).where(inArray(channels.id, ids));
  const unparented = rows.filter((row) => (row.type === "thread" || row.type === "task") && (!row.parentChannelId || (row.type === "thread" && !row.parentMessageId)));
  const projections = new Map((await listActiveJointThreadProjectionsForThreads({ localThreadChannelIds: unparented.map((row) => row.id) }))
    .filter((projection) => projection.localServerId === serverId)
    .map((projection) => [projection.localThreadChannelId, projection]));
  const withParents = rows.map((row) => {
    const projection = projections.get(row.id);
    return projection ? {
      ...row,
      parentChannelId: row.parentChannelId ?? projection.localParentChannelId,
      parentMessageId: row.parentMessageId ?? projection.canonicalParentMessageId,
    } : row;
  });
  const parentIds = [...new Set(withParents.flatMap((row) => row.parentChannelId ? [row.parentChannelId] : []))];
  const parents = new Map((parentIds.length === 0 ? [] : await db.select({ id: channels.id, type: channels.type, name: channels.name })
    .from(channels).where(inArray(channels.id, parentIds))).map((row) => [row.id, row]));
  return new Map(withParents.map((row) => {
    const parent = row.parentChannelId ? parents.get(row.parentChannelId) : undefined;
    return [row.id, {
      id: row.id,
      type: row.type,
      name: row.name,
      ...(parent ? { parent: { id: parent.id, type: parent.type, name: parent.name } } : {}),
      ...(row.parentMessageId ? { parentMessageId: row.parentMessageId } : {}),
    }];
  }));
}

/** Who asked, by name (null when the agent or person is gone). */
async function requestersOf(rows: readonly Candidate[]): Promise<Map<string, ToAnswerItem["requester"]>> {
  const db = getDb();
  const agentIds = [...new Set(rows.flatMap((row) => row.requesterAgentId ? [row.requesterAgentId] : []))];
  const userIds = [...new Set(rows.flatMap((row) => row.requesterUserId ? [row.requesterUserId] : []))];
  const agentRows = agentIds.length === 0 ? [] : await db.select({ id: agents.id, name: agents.name, displayName: agents.displayName, deletedAt: agents.deletedAt })
    .from(agents).where(inArray(agents.id, agentIds));
  const userRows = userIds.length === 0 ? [] : await db.select({ id: users.id, name: users.name, displayName: users.displayName })
    .from(users).where(inArray(users.id, userIds));
  const byAgent = new Map(agentRows.filter((row) => !row.deletedAt).map((row) => [row.id, { type: "agent" as const, id: row.id, name: row.displayName?.trim() || row.name }]));
  const byUser = new Map(userRows.map((row) => [row.id, { type: "user" as const, id: row.id, name: row.displayName?.trim() || row.name }]));
  return new Map(rows.map((row) => [row.messageId, (row.requesterAgentId ? byAgent.get(row.requesterAgentId) : row.requesterUserId ? byUser.get(row.requesterUserId) : undefined) ?? null]));
}

function cut(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > TO_ANSWER_TEXT_MAX ? `${line.slice(0, TO_ANSWER_TEXT_MAX - 1)}…` : line;
}

/** The card's own words: a question card's first question (a confirm when it has one option), a request card's note and title. */
function cardContent(candidate: Candidate): Pick<ToAnswerItem, "kind" | "text" | "moreQuestions" | "request"> | null {
  if (candidate.actionType === "question:ask") {
    const questions = (candidate.payload as Partial<QuestionAskAction>).questions;
    const first = Array.isArray(questions) ? questions[0] : undefined;
    if (!first) return null;
    return { kind: isQuestionAskConfirm(first) ? "confirm" : "question", text: cut(first.text), moreQuestions: questions!.length - 1 };
  }
  const action = candidate.payload as Partial<PreparedRequestAction>;
  // The title its card shows (the server-built card spec on the carrier, as every client reads it).
  const served = withStoredActionCardSpec(candidate.actionMetadata);
  const spec = isRecord(served) && isRecord(served.presentation) ? parseActionCardSpec(served.presentation.card, { mode: "read" }) : { ok: false as const };
  if (!spec.ok) return null;
  return {
    kind: "request",
    text: typeof action.note === "string" ? cut(action.note) : null,
    moreQuestions: 0,
    request: { title: spec.card.title },
  };
}

/** One page of candidates as the reader may see them: open, theirs to answer, in a conversation they read. */
async function waitingOf(page: readonly Candidate[], serverId: ServerId, userId: string, now: number): Promise<Waiting[]> {
  const open = page.flatMap((candidate) => {
    const addressee = addresseeOf(candidate.payload, userId);
    const card = addressee ? openCard(candidate, now) : null;
    return addressee && card ? [{ candidate, addressee, expiresAt: card.expiresAt }] : [];
  });
  // The reader's own conversation for each carrier (a Joint Channel's projection), then canView on it.
  const localIds = await personLocalConversationIds(open.map(({ candidate }) => candidate.carrier), serverId);
  const withLocal = open.map((row, index) => ({ ...row, localId: localIds[index]! })).filter((row) => row.localId);
  const visible = await canView({ type: "user", id: userId, serverId }, withLocal.map((row) => ({ kind: "conversation" as const, channelId: row.localId })));
  const seen = withLocal.filter((_, index) => visible[index]);
  const answerable = await filterAnswerable(seen.map((row) => row.candidate), serverId, userId);
  return seen.flatMap((row) => {
    if (!answerable.has(row.candidate.messageId)) return [];
    const content = cardContent(row.candidate);
    return content ? [{ ...row, content }] : [];
  });
}

type Waiting = {
  candidate: Candidate;
  addressee: "you" | "anyone";
  expiresAt: string | null;
  localId: string;
  content: NonNullable<ReturnType<typeof cardContent>>;
};

/**
 * The cards waiting on `userId` in `serverId`, newest first: at most
 * TO_ANSWER_LIST_LIMIT, and how many wait in all. Reads candidates page by
 * page until they run out or TO_ANSWER_MAX_PAGES are read (then `capped`:
 * older cards may wait too). The caller checks the flag.
 */
export async function listToAnswer(args: { serverId: ServerId; userId: string; now?: number }): Promise<ToAnswerListResponse> {
  const { serverId, userId } = args;
  const now = args.now ?? Date.now();
  const window = await getServerHistoryWindowForRead(serverId);
  const waiting: Waiting[] = [];
  let after: Candidate | null = null;
  let capped = false;
  for (let read = 0; ; read++) {
    if (read === TO_ANSWER_MAX_PAGES) {
      capped = true;
      break;
    }
    const page = await readToAnswerCandidates(serverId, userId, window.cutoff, after);
    waiting.push(...await waitingOf(page, serverId, userId, now));
    if (page.length < TO_ANSWER_CANDIDATE_PAGE) break;
    after = page[page.length - 1]!;
  }
  const shown = waiting.slice(0, TO_ANSWER_LIST_LIMIT);
  const [conversations, requesters] = await Promise.all([
    conversationsOf(shown.map((row) => row.localId), serverId),
    requestersOf(shown.map((row) => row.candidate)),
  ]);
  const items = shown.flatMap((row): ToAnswerItem[] => {
    const conversation = conversations.get(row.localId);
    if (!conversation) return [];
    return [{
      messageId: row.candidate.messageId,
      ...row.content,
      addressee: row.addressee,
      // A Joint conversation's canonical id (its carrier's), where the reader's is a local face.
      conversation: row.candidate.carrier.id === row.localId ? conversation : { ...conversation, canonicalId: row.candidate.carrier.id },
      requester: requesters.get(row.candidate.messageId) ?? null,
      createdAt: row.candidate.createdAt.toISOString(),
      expiresAt: row.expiresAt,
    }];
  });
  return { items, count: waiting.length, ...(capped ? { capped: true as const } : {}) };
}
