/**
 * A card asking ONE person for their own MCP account (#wg-apps-ux:#49 item 4, design acct-10):
 * "{agent} wants to use your {app} account", "Not now" / "Use my account". It is the
 * `integration:connect_mcp` card with `addressee` set; without it the card is today's open one.
 *
 * Tenny's rules (#wg-apps-ux:#49 6e1f52a8), each enforced here:
 * - Decided at the press, on the server (useMcpAccountRequest): one tap only when the Agent is the
 *   person's own (created by them) AND they have exactly one ready personal
 *   account for the App; otherwise a confirm step naming the Agent's owner and the account, or the
 *   normal sign-in when they have none. The card expires (ACTION_CARD_EXPIRY_MS).
 * - Never weaker than the settings page: the grant is setMcpConnectionAgents `add` (the agents API's
 *   own write: personal grants by their owner, flag on, a findable Agent, a usable account), in the
 *   person's own session, under their membership fence and the account-write rate limit.
 * - The Agent learns nothing before a grant: the card is raised the same whether or not the person
 *   has an account; "Not now", "stop asking" and the rate limit all end in the same refusal
 *   (mcpAccountRequestHeld), and the card's thread reply is the same for every answer.
 * - The wording is the server's, from fixed fields (the card's spec, actionCardSpecBuilder).
 * - The grant is that Agent, App, account and Server only: a personal grant, listed in the person's
 *   accounts with revoke. Personal accounts only, never a shared one.
 * - In a channel everyone sees only "Answered" (the message's result is the same for every
 *   answer); the answer itself is kept on the server's action_cards row (AnswerRecord), read back
 *   only by the addressee (readMcpAccountRequest) and told to the Agent's owner.
 * - One addressee, a per-Agent rate limit, "stop asking" per Agent and App, and the grant audited
 *   (`mcp_connection.agents_changed`, `via: request_card`).
 *
 * ⚠️ "Stop asking" and the "Not now" cooldown live only on the answered card's action_cards row
 * (mcpAccountRequestHeld reads them there; no table of their own, no migration). Nothing prunes
 * action_cards by age today, but a row goes with its card message (`message_id` ON DELETE CASCADE:
 * the message or its channel deleted), and then "stop asking" quietly ends. Anything that ever
 * prunes old cards must keep answered request cards whose `result.answer` is `stop_asking`; a
 * table of its own is the follow-up once migrations reopen.
 */
import { and, count, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { ACTION_CARD_EXPIRY_MS, MCP_ACCOUNT_REQUEST_CARD_FEATURE_FLAG_KEY, type ActionCardMetadata, type McpPersonalGrantRefusal, type ServerRole } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { actionCards, agents, channelHumans, channels, managedMcpCredentials, managedMcpServers, messages, serverMembers, users } from "../db/schema";
import { actionCardPresentationFor, storedActionCardSpecNames } from "./actionCardPresentation";
import { agentFindableBy } from "./agentMemberListPolicy";
import { evaluateFeatureFlag } from "./featureFlagService";
import { setMcpConnectionAgents } from "./managedMcpAccountsService";
import { mcpAgentOwnerUserId } from "./managedMcpConnectionOwnership";
import {
  isNonGuestMemberRole,
  liveServerMemberRole,
  mcpPersonalAccountsEnabled,
  roleCanAlwaysConnectPersonal,
} from "./managedMcpPersonalAccounts";
import type { PersonalGrantNotice } from "./managedMcpAccountNotices";
import { liveUserDisplayName } from "./managedMcpSignedInBy";

/** New request cards one Agent may raise in an hour, across Apps and people. */
export const MCP_ACCOUNT_REQUEST_AGENT_HOURLY_LIMIT = 3;
/** After "Not now", no new card for that Agent, App and person for this long. */
export const MCP_ACCOUNT_REQUEST_NOT_NOW_COOLDOWN_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
/** An addressed card stops taking an answer after this (and stops holding the Agent's other requests). */
export const MCP_ACCOUNT_REQUEST_CARD_TTL_MS = 24 * HOUR_MS;
/** A refused call's origin message names whom to ask only while it is this recent. */
export const MCP_ACCOUNT_REQUEST_ORIGIN_MAX_AGE_MS = 6 * HOUR_MS;

/** `mcp_account_request_card` for this Server (default off; any failure reads as off). */
export async function mcpAccountRequestCardEnabled(serverId: string, executor: DatabaseExecutor = getDb()): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: MCP_ACCOUNT_REQUEST_CARD_FEATURE_FLAG_KEY, serverId }, executor)).enabled === true;
  } catch {
    return false;
  }
}

export type McpAccountRequestAnswer = "granted" | "not_now" | "stop_asking";

/**
 * What the server keeps on the card's action_cards row once the addressee answered. The message
 * (which the whole channel reads) carries only the neutral `mcp-connection` result.
 */
interface AnswerRecord {
  kind: "mcp-connection";
  mcpServerId: string;
  agentId: string;
  answer: McpAccountRequestAnswer;
  answeredByUserId: string;
  answeredAt: string;
  /** `granted`: the personal Connection given. */
  connectionId?: string;
}

export class McpAccountRequestError extends Error {
  constructor(public readonly status: 403 | 404 | 409 | 410, public readonly code: string, message: string) {
    super(message);
    this.name = "McpAccountRequestError";
  }
}

const notFound = () => new McpAccountRequestError(404, "MCP_ACCOUNT_REQUEST_NOT_FOUND", "This account request was not found.");

/* ------------------------------------------------------------------ raising */

/**
 * Who a refused call's card asks (or null: today's open card). The sender of the message the Agent
 * was handling (the call's origin, already checked by resolveMcpCallOrigin), when they could lend
 * their own account here: a human, non-guest member, with `mcp_personal_accounts` on, for an OAuth
 * App that lets members connect their own account (or the person is an owner or admin). Never
 * reads whether they have one.
 */
export async function mcpAccountRequestAddressee(
  db: DatabaseExecutor,
  input: { serverId: string; mcpServerId: string; originMessageId: string | undefined },
): Promise<string | null> {
  if (!input.originMessageId) return null;
  const [message] = await db
    .select({ senderType: messages.senderType, senderId: messages.senderId, createdAt: messages.createdAt })
    .from(messages)
    .where(eq(messages.id, input.originMessageId))
    .limit(1);
  if (!message || message.senderType !== "user") return null;
  // The origin comes from the agent's request (only its channel is checked, resolveMcpCallOrigin):
  // only a recent message names whom to ask, so an agent can't reach back to anyone who ever wrote
  // in a channel it is in. An older origin keeps today's open card.
  if (Date.now() - message.createdAt.getTime() > MCP_ACCOUNT_REQUEST_ORIGIN_MAX_AGE_MS) return null;
  return await mcpAccountRequestEligible(db, { serverId: input.serverId, mcpServerId: input.mcpServerId, userId: message.senderId })
    ? message.senderId
    : null;
}

/**
 * A `raft integration login --target` card into a DM between the Agent and one person: that
 * person, so their "Not now", "stop asking" and the Agent's limit hold it too (and, when they could
 * lend their own account, the card asks them). Null for any other conversation.
 */
export async function mcpAccountRequestDmPerson(db: DatabaseExecutor, channelId: string): Promise<string | null> {
  const [channel] = await db.select({ type: channels.type }).from(channels).where(eq(channels.id, channelId)).limit(1);
  if (channel?.type !== "dm") return null;
  const humans = await db.select({ userId: channelHumans.userId }).from(channelHumans).where(eq(channelHumans.channelId, channelId)).limit(2);
  return humans.length === 1 ? humans[0]!.userId : null;
}

/** Whether this person could lend their own account for the App here (as mcpAccountRequestAddressee, without the message). */
export async function mcpAccountRequestEligible(db: DatabaseExecutor, input: { serverId: string; mcpServerId: string; userId: string }): Promise<boolean> {
  if (!await mcpAccountRequestCardEnabled(input.serverId, db)) return false;
  if (!await mcpPersonalAccountsEnabled(input.serverId, db)) return false;
  const [app] = await db
    .select({ authMode: managedMcpServers.authMode, membersCanConnect: managedMcpServers.membersCanConnect })
    .from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, input.mcpServerId), eq(managedMcpServers.serverId, input.serverId)))
    .limit(1);
  if (!app || app.authMode !== "oauth") return false;
  const role = await liveServerMemberRole(db, input.serverId, input.userId);
  return isNonGuestMemberRole(role) && (app.membersCanConnect || roleCanAlwaysConnectPersonal(role));
}

/** Every connect card this Agent raised (addressed or open): what its hourly limit counts. */
const connectCardsOf = (serverId: string, agentId: string) => and(
  eq(actionCards.serverId, serverId),
  eq(actionCards.requesterAgentId, agentId),
  eq(actionCards.actionType, "integration:connect_mcp"),
);

const addressedCardsOf = (serverId: string, agentId: string) => and(
  eq(actionCards.serverId, serverId),
  eq(actionCards.requesterAgentId, agentId),
  eq(actionCards.actionType, "integration:connect_mcp"),
  sql`${actionCards.payload} -> 'addressee' ->> 'userId' IS NOT NULL`,
);

/**
 * No new card now (the Agent's refusal says so, in the same words whichever applies): the Agent
 * already raised MCP_ACCOUNT_REQUEST_AGENT_HOURLY_LIMIT connect cards this hour, or this person
 * answered "stop asking" for this Agent and App, or "Not now" within the cooldown.
 */
export async function mcpAccountRequestHeld(
  db: DatabaseExecutor,
  input: { serverId: string; agentId: string; mcpServerId: string; userId: string; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  // Every connect card the Agent raised counts, so open `--target` cards can't be used to keep asking.
  const [recent] = await db
    .select({ count: count() })
    .from(actionCards)
    .where(and(connectCardsOf(input.serverId, input.agentId), gt(actionCards.createdAt, new Date(now.getTime() - HOUR_MS))));
  if ((recent?.count ?? 0) >= MCP_ACCOUNT_REQUEST_AGENT_HOURLY_LIMIT) return true;
  const answers = await db
    .select({ answer: sql<string>`${actionCards.result} ->> 'answer'`, answeredAt: sql<string>`${actionCards.result} ->> 'answeredAt'` })
    .from(actionCards)
    .where(and(
      addressedCardsOf(input.serverId, input.agentId),
      sql`${actionCards.payload} ->> 'mcpServerId' = ${input.mcpServerId}`,
      sql`${actionCards.payload} -> 'addressee' ->> 'userId' = ${input.userId}`,
      sql`${actionCards.result} ->> 'answer' IN ('not_now', 'stop_asking')`,
    ))
    .orderBy(desc(sql`${actionCards.result} ->> 'answeredAt'`));
  if (answers.some((row) => row.answer === "stop_asking")) return true;
  const lastNotNow = answers.find((row) => row.answer === "not_now");
  return lastNotNow !== undefined && now.getTime() - Date.parse(lastNotNow.answeredAt) < MCP_ACCOUNT_REQUEST_NOT_NOW_COOLDOWN_MS;
}

/**
 * When a card prepared now expires (MCP_ACCOUNT_REQUEST_CARD_TTL_MS), for the stored action's
 * `expiresAt`. Short, so an unanswered card asking one person doesn't hold the Agent's requests to
 * everyone else for the 30 days an open card lasts (ensureMcpConnectionCard reuses it until then).
 */
export function mcpAccountRequestExpiresAt(createdAt: Date): string {
  return new Date(createdAt.getTime() + MCP_ACCOUNT_REQUEST_CARD_TTL_MS).toISOString();
}

/* ------------------------------------------------------------------ the card */

type ConnectAction = Extract<NonNullable<ActionCardMetadata["action"]>, { type: "integration:connect_mcp" }>;

interface LoadedRequest {
  cardId: string;
  messageId: string;
  state: string;
  createdAt: Date;
  action: ConnectAction & { addressee: { kind: "user"; userId: string } };
  record: AnswerRecord | null;
}

/** The addressed card, for its addressee only: anyone else gets the 404 a missing card gets. */
async function loadRequest(
  db: DatabaseExecutor,
  input: { serverId: string; messageId: string; userId: string; lock: boolean },
): Promise<LoadedRequest> {
  const query = db
    .select({ id: actionCards.id, state: actionCards.state, createdAt: actionCards.createdAt, payload: actionCards.payload, result: actionCards.result })
    .from(actionCards)
    .where(and(
      eq(actionCards.serverId, input.serverId),
      eq(actionCards.messageId, input.messageId),
      eq(actionCards.actionType, "integration:connect_mcp"),
    ))
    .limit(1);
  const [card] = input.lock ? await query.for("update") : await query;
  const action = card?.payload as ConnectAction | undefined;
  if (!card || !action?.addressee) throw notFound();
  // Anyone else learns nothing, not even that the card asks someone (Warden, slock#17647): 404.
  if (action.addressee.userId !== input.userId) throw notFound();
  const record = (card.result as Partial<AnswerRecord> | null)?.answer ? card.result as AnswerRecord : null;
  return {
    cardId: card.id,
    messageId: input.messageId,
    state: card.state,
    createdAt: card.createdAt,
    action: action as LoadedRequest["action"],
    record,
  };
}

const expired = (request: LoadedRequest, now: Date) => request.action.expiresAt
  ? now.getTime() >= Date.parse(request.action.expiresAt)
  : now.getTime() - request.createdAt.getTime() >= ACTION_CARD_EXPIRY_MS;

/**
 * Ends the card (or, closed already because a grant admitted its Agent, records the answer on it):
 * `executed`, the same neutral `mcp-connection` result on the message whatever the answer (its spec
 * reads "Answered"), the answer itself only on the action_cards row.
 */
async function recordAnswer(
  tx: DatabaseExecutor,
  request: LoadedRequest,
  input: { userId: string; answer: McpAccountRequestAnswer; connectionId?: string; now: Date },
): Promise<{ ended: boolean }> {
  const record: AnswerRecord = {
    kind: "mcp-connection",
    mcpServerId: request.action.mcpServerId,
    agentId: request.action.agentId,
    answer: input.answer,
    answeredByUserId: input.userId,
    answeredAt: input.now.toISOString(),
    ...(input.connectionId ? { connectionId: input.connectionId } : {}),
  };
  const [current] = await tx.select({ state: actionCards.state }).from(actionCards).where(eq(actionCards.id, request.cardId)).limit(1);
  if (current?.state !== "prepared") {
    await tx.update(actionCards).set({ result: record as unknown as object, updatedAt: input.now }).where(eq(actionCards.id, request.cardId));
    return { ended: false };
  }
  const shown = { kind: "mcp-connection" as const, mcpServerId: request.action.mcpServerId, agentId: request.action.agentId };
  await tx.update(actionCards).set({
    state: "executed",
    executedAt: input.now,
    executedByUserId: input.userId,
    result: record as unknown as object,
    updatedAt: input.now,
  }).where(eq(actionCards.id, request.cardId));
  const [messageRow] = await tx.select({ actionMetadata: messages.actionMetadata }).from(messages).where(eq(messages.id, request.messageId)).limit(1);
  const existing = (messageRow?.actionMetadata ?? null) as Partial<ActionCardMetadata> | null;
  if (existing?.kind === "action-card" && existing.action?.type === "integration:connect_mcp") {
    const [actor] = await tx.select({ name: users.name, displayName: users.displayName }).from(users).where(eq(users.id, input.userId)).limit(1);
    await tx.update(messages).set({
      actionMetadata: {
        ...existing,
        kind: "action-card",
        presentation: actionCardPresentationFor(existing.action, { result: shown, names: storedActionCardSpecNames(existing.presentation) }),
        state: "executed",
        executedAt: input.now.toISOString(),
        executedByUserId: input.userId,
        executedByUserName: actor?.displayName ?? actor?.name ?? null,
        result: shown,
      } as ActionCardMetadata,
      updatedAt: input.now,
    }).where(eq(messages.id, request.messageId));
  }
  return { ended: true };
}

/* ------------------------------------------------------------------ what the person is shown */

export interface McpAccountRequestSubject {
  app: { id: string; name: string };
  agent: { id: string; name: string };
  /** The Agent is the person's own (created by them). */
  agentIsYours: boolean;
  /** Its owner, a live member of this Server; null when it has none (created by an agent, or its owner left or was retired). */
  agentOwner: { userId: string; displayName: string | null } | null;
}

async function subjectOf(
  db: DatabaseExecutor,
  input: { serverId: string; userId: string; action: LoadedRequest["action"] },
): Promise<McpAccountRequestSubject & { appEnabled: boolean; appAuthMode: string; tools: { count: number; readOnlyCount: number } }> {
  const [app] = await db
    .select({ id: managedMcpServers.id, name: managedMcpServers.name, enabled: managedMcpServers.enabled, authMode: managedMcpServers.authMode, toolCatalog: managedMcpServers.toolCatalog })
    .from(managedMcpServers)
    .where(and(eq(managedMcpServers.id, input.action.mcpServerId), eq(managedMcpServers.serverId, input.serverId)))
    .limit(1);
  const [agent] = await db
    .select({ id: agents.id, name: agents.name, displayName: agents.displayName, creatorType: agents.creatorType, creatorId: agents.creatorId })
    .from(agents)
    // A leftover personal assistant is no Agent to anyone, its owner included (#proj-assistant:#41).
    .where(and(eq(agents.id, input.action.agentId), eq(agents.serverId, input.serverId), isNull(agents.deletedAt), isNull(agents.assistantOwnerUserId), agentFindableBy({ userId: input.userId })))
    .limit(1);
  if (!app || !agent) throw notFound();
  const ownerUserId = mcpAgentOwnerUserId(agent);
  let agentOwner: McpAccountRequestSubject["agentOwner"] = null;
  if (ownerUserId) {
    const [owner] = await db
      .select({ name: users.name, displayName: users.displayName, retiredAt: users.retiredAt, role: serverMembers.role })
      .from(users)
      .innerJoin(serverMembers, and(eq(serverMembers.userId, users.id), eq(serverMembers.serverId, input.serverId)))
      .where(eq(users.id, ownerUserId))
      .limit(1);
    if (owner && owner.retiredAt === null) agentOwner = { userId: ownerUserId, displayName: liveUserDisplayName(owner) };
  }
  return {
    app: { id: app.id, name: app.name },
    agent: { id: agent.id, name: agent.displayName || agent.name },
    agentIsYours: ownerUserId === input.userId,
    agentOwner,
    appEnabled: app.enabled,
    appAuthMode: app.authMode,
    tools: {
      count: app.toolCatalog.length,
      readOnlyCount: app.toolCatalog.filter((tool) => tool.annotations?.readOnlyHint === true).length,
    },
  };
}

/** The person's own ready personal accounts for the App, oldest first. */
async function readyOwnAccounts(db: DatabaseExecutor, input: { serverId: string; mcpServerId: string; userId: string }) {
  return db
    .select({ connectionId: managedMcpCredentials.id, name: managedMcpCredentials.name, label: managedMcpCredentials.accountLabel })
    .from(managedMcpCredentials)
    .where(and(
      eq(managedMcpCredentials.serverId, input.serverId),
      eq(managedMcpCredentials.mcpServerId, input.mcpServerId),
      eq(managedMcpCredentials.ownerKind, "personal"),
      eq(managedMcpCredentials.ownerUserId, input.userId),
      eq(managedMcpCredentials.authStatus, "ready"),
    ))
    .orderBy(managedMcpCredentials.createdAt, managedMcpCredentials.id);
}

/* ------------------------------------------------------------------ the press */

export type McpAccountRequestUseResult = McpAccountRequestSubject & (
  | { outcome: "granted"; account: { connectionId: string; name: string | null; label: string | null } }
  | {
    outcome: "confirm";
    accounts: Array<{ connectionId: string; name: string | null; label: string | null }>;
    /** Raft Apps only (`oauth_clients.data_access_summary`); always null for an MCP App. */
    dataAccessSummary: null;
    /**
     * The App's tools, and how many the App itself says only read (`readOnlyHint`: the MCP server's
     * own claim, checked by nothing). Never word it as a promise (Tenny, #wg-apps-ux:#49 9ad0501d).
     */
    tools: { count: number; readOnlyCount: number };
  }
  | { outcome: "sign_in" }
  /**
   * #wg-apps-ux:#61: the Agent can't be given this person's account (classifyPersonalGrantTarget):
   * it is on another member's own account, or the App is turned off for it. Nothing changed; the
   * card stays open.
   */
  | { outcome: "not_given"; reason: McpPersonalGrantRefusal }
);

/**
 * "Use my account", in the person's fenced transaction (the route's withActorMembershipFence).
 * `connectionId`: the account the person confirmed. Grants only with the agents API's own write.
 */
export async function useMcpAccountRequest(
  tx: DatabaseExecutor,
  input: { serverId: string; messageId: string; userId: string; role: ServerRole; connectionId?: string; confirmed?: boolean; now?: Date },
  closedCards: string[],
): Promise<{ result: McpAccountRequestUseResult; grantNotice: PersonalGrantNotice | null; changedAgentIds: string[]; ended: boolean }> {
  const now = input.now ?? new Date();
  const request = await loadRequest(tx, { ...input, lock: true });
  if (expired(request, now)) throw new McpAccountRequestError(410, "MCP_ACCOUNT_REQUEST_EXPIRED", "This request has expired.");
  if (request.state !== "prepared" || request.record) {
    throw new McpAccountRequestError(409, "MCP_ACCOUNT_REQUEST_ANSWERED", "This request was already answered.");
  }
  const subject = await subjectOf(tx, { serverId: input.serverId, userId: input.userId, action: request.action });
  if (!subject.appEnabled) throw new McpAccountRequestError(409, "MCP_ACCOUNT_REQUEST_APP_DISABLED", `${subject.app.name} is turned off on this server.`);
  // Personal accounts only (an OAuth App, the Server flag on, a non-guest member): as the page.
  if (subject.appAuthMode !== "oauth" || !isNonGuestMemberRole(input.role) || !await mcpPersonalAccountsEnabled(input.serverId, tx)) {
    throw new McpAccountRequestError(409, "MCP_ACCOUNT_REQUEST_UNAVAILABLE", "Your own account can't be used for this App here.");
  }
  const { appEnabled: _enabled, appAuthMode: _authMode, tools, ...shown } = subject;
  const accounts = await readyOwnAccounts(tx, { serverId: input.serverId, mcpServerId: request.action.mcpServerId, userId: input.userId });
  if (accounts.length === 0) {
    // Someone else's Agent: the confirm step (its owner, the tools, no accounts) comes first even
    // when the sign-in will make the account, since the sign-in's callback grants it (Warden,
    // slock#17647). `sign_in` only once they confirmed (`confirmed: true`), or for their own Agent.
    if (!subject.agentIsYours && input.confirmed !== true) {
      return {
        result: { ...shown, outcome: "confirm", accounts: [], dataAccessSummary: null, tools },
        grantNotice: null,
        changedAgentIds: [],
        ended: false,
      };
    }
    return { result: { ...shown, outcome: "sign_in" }, grantNotice: null, changedAgentIds: [], ended: false };
  }
  let chosen: (typeof accounts)[number] | undefined;
  if (input.connectionId !== undefined) {
    chosen = accounts.find((account) => account.connectionId === input.connectionId);
    if (!chosen) throw new McpAccountRequestError(409, "MCP_ACCOUNT_REQUEST_ACCOUNT_UNAVAILABLE", "That account can't be used: choose one of your signed-in accounts.");
  } else if (subject.agentIsYours && accounts.length === 1) {
    chosen = accounts[0];
  }
  if (!chosen) {
    return {
      result: { ...shown, outcome: "confirm", accounts, dataAccessSummary: null, tools },
      grantNotice: null,
      changedAgentIds: [],
      ended: false,
    };
  }
  const written = await setMcpConnectionAgents(tx, {
    serverId: input.serverId,
    connectionId: chosen.connectionId,
    actorUserId: input.userId,
    actorRole: input.role,
    agentIds: [request.action.agentId],
    mode: "add",
    onUnavailable: "refuse",
    via: "request_card",
  }, closedCards);
  // Refused by the same rule as the settings page (#wg-apps-ux:#61): nothing written, the card stays open.
  const notGiven = written.personal?.notGiven.find((item) => item.agentId === request.action.agentId);
  if (notGiven) {
    return { result: { ...shown, outcome: "not_given", reason: notGiven.reason }, grantNotice: null, changedAgentIds: [], ended: false };
  }
  const { ended } = await recordAnswer(tx, request, { userId: input.userId, answer: "granted", connectionId: chosen.connectionId, now });
  return {
    result: { ...shown, outcome: "granted", account: chosen },
    grantNotice: written.personal?.notice ?? null,
    changedAgentIds: written.changedAgentIds,
    ended,
  };
}

/**
 * "Not now" (and, then or later while the card lasts, "stop asking"). Answers nothing back: a
 * repeat, or "stop asking" after "Not now", is accepted; anything else after an answer changes
 * nothing.
 */
export async function declineMcpAccountRequest(
  tx: DatabaseExecutor,
  input: { serverId: string; messageId: string; userId: string; stopAsking: boolean; now?: Date },
): Promise<{ ended: boolean; answered: boolean; mcpServerId: string; agentId: string }> {
  const now = input.now ?? new Date();
  const request = await loadRequest(tx, { ...input, lock: true });
  if (expired(request, now)) throw new McpAccountRequestError(410, "MCP_ACCOUNT_REQUEST_EXPIRED", "This request has expired.");
  const ids = { mcpServerId: request.action.mcpServerId, agentId: request.action.agentId };
  const answer: McpAccountRequestAnswer = input.stopAsking ? "stop_asking" : "not_now";
  if (request.record) {
    if (request.record.answer === "not_now" && input.stopAsking) {
      await tx.update(actionCards)
        .set({ result: { ...request.record, answer: "stop_asking" } as unknown as object, updatedAt: now })
        .where(eq(actionCards.id, request.cardId));
    }
    return { ended: false, answered: false, ...ids };
  }
  if (request.state !== "prepared") {
    // Closed because someone else's grant admitted the Agent: the person's answer is still kept,
    // but the owner isn't told "not shared" about an Agent that has an account now.
    await recordAnswer(tx, request, { userId: input.userId, answer, now });
    return { ended: false, answered: false, ...ids };
  }
  const { ended } = await recordAnswer(tx, request, { userId: input.userId, answer, now });
  return { ended, answered: true, ...ids };
}

/** The addressee's own view of the card (GET /api/mcp/account-requests/:messageId); anyone else 404. */
export async function readMcpAccountRequest(input: { serverId: string; messageId: string; userId: string }): Promise<McpAccountRequestSubject & {
  expiresAt: string;
  myAnswer: "granted" | "declined" | null;
  account: { connectionId: string; name: string | null; label: string | null } | null;
  stopAsking: boolean;
}> {
  const db = getDb();
  const request = await loadRequest(db, { ...input, lock: false });
  const { appEnabled: _enabled, appAuthMode: _authMode, tools: _tools, ...shown } = await subjectOf(db, { serverId: input.serverId, userId: input.userId, action: request.action });
  const answer = request.record?.answer ?? null;
  let account: { connectionId: string; name: string | null; label: string | null } | null = null;
  if (answer === "granted" && request.record?.connectionId) {
    const [row] = await db
      .select({ connectionId: managedMcpCredentials.id, name: managedMcpCredentials.name, label: managedMcpCredentials.accountLabel })
      .from(managedMcpCredentials)
      .where(and(eq(managedMcpCredentials.id, request.record.connectionId), eq(managedMcpCredentials.ownerUserId, input.userId)))
      .limit(1);
    account = row ?? null;
  }
  return {
    ...shown,
    expiresAt: request.action.expiresAt ?? mcpAccountRequestExpiresAt(request.createdAt),
    myAnswer: answer === "granted" ? "granted" : answer === null ? null : "declined",
    account,
    stopAsking: answer === "stop_asking",
  };
}

/**
 * A sign-in started from the card (`intent.actionCardMessageId`, with `intent.agentIds`) gave the
 * new account to the card's Agent: the card records "granted" for its addressee. After the
 * callback's grant committed; best effort, never throws. Only when the starter is the addressee and
 * the Agent now holds this Connection.
 */
export async function recordMcpAccountRequestSignIn(input: {
  serverId: string;
  messageId: string;
  userId: string;
  /** The App the sign-in was for: only a card for that App records it. */
  mcpServerId: string;
  connectionId: string;
  grantedAgentIds: readonly string[];
}): Promise<{ ended: boolean }> {
  try {
    return await getDb().transaction(async (tx) => {
      const request = await loadRequest(tx, { serverId: input.serverId, messageId: input.messageId, userId: input.userId, lock: true });
      if (request.record || request.action.mcpServerId !== input.mcpServerId || expired(request, new Date())) return { ended: false };
      if (!input.grantedAgentIds.includes(request.action.agentId)) return { ended: false };
      return recordAnswer(tx, request, { userId: input.userId, answer: "granted", connectionId: input.connectionId, now: new Date() });
    });
  } catch (error) {
    if (!(error instanceof McpAccountRequestError)) console.warn("mcp.account_request.sign_in_record_failed", error instanceof Error ? error.message : "unknown");
    return { ended: false };
  }
}
