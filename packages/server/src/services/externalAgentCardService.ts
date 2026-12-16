// The `agent:create_external` card (#raft-architecture:#64, proposal v3;
// Tenny's rulings, #raft-architecture:b72d507f 228139be): an agent proposes an
// external agent it will run, a person confirms it, and the proposer claims
// the new agent's login once. The shared contract is
// packages/shared/src/externalAgentLoginHandoff.ts.
//
// - Prepare (actionCardsService, through the checks here): the flag, the
//   name, a free seat, and at most AGENT_CREATE_EXTERNAL_MAX_PENDING_PER_AGENT
//   cards of this agent waiting for a person.
// - Confirm (confirmExternalAgentCard): a card past its 30 days is refused
//   (409 ACTION_CARD_EXPIRED, before the create and again under its lock). One transaction. The agent is made by
//   agentService.createAgent with the external runtime, the path POST
//   /api/agents takes with `external: true` (its seat, handle and
//   `createAgents` checks under the create lock), then, inside it
//   (afterInsert): the card is checked again under its lock, the person's
//   choices may only tighten the card, the agent joins each channel the
//   person may add members to, the origin row records the handoff, and the
//   card is marked executed. No key exists.
// - Claim (claimExternalAgentLogin): the proposing agent with its own key,
//   once, within EXTERNAL_AGENT_LOGIN_CLAIM_WINDOW_MS. Checked again: the
//   proposer is on the server and not paused, the new agent is not deleted,
//   the person who confirmed may still create agents and is still signed in
//   where they confirmed (a confirm from anything but their own web sign-in
//   recorded none, and is refused as signed out). Only then is the key minted, issued by that person
//   and recorded as delivered to the proposer (agent_credentials
//   .delivered_to_agent_id). The raw key is in the answer only: never in a
//   trace, a log, an audit row or the agent's activity record.
// - Cancel (cancelExternalAgentLogin): the person who confirmed or a server
//   owner/admin, before the claim. The agent stays.
//
// The card redraws from the origin row (redrawExternalAgentCard) after a
// claim, a cancel or a late claim; a card nobody claimed in time is served as
// expired (withExternalAgentLoginServedState, actionCardPresentation.ts).

import { and, count, eq, gte, isNull, sql } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import {
  ACTION_CARD_EXPIRY_MS,
  AGENT_CREATE_EXTERNAL_CARD_FEATURE_FLAG_KEY,
  AGENT_CREATE_EXTERNAL_MAX_PENDING_PER_AGENT,
  EXTERNAL_AGENT_LOGIN_CLAIM_WINDOW_MS,
  EXTERNAL_AGENT_RUNTIME_ID,
  EXTERNAL_AGENT_RUNTIME_MODEL,
  RUNTIME_CONFIG_VERSION,
  hydrateRuntimeConfig,
  isExternalAgentLoginCardRefusal,
  validateAgentName,
  type ActionCardMetadata,
  type ActionCardResult,
  type AgentCreateExternalAction,
  type ClaimExternalAgentLoginResponse,
  type CreateExternalAgentFromCardRequest,
  type ExternalAgentCardOrigin,
  type ExternalAgentCardOriginView,
  type ExternalAgentLoginCardRefusal,
  type ExternalAgentLoginHandoffState,
  type RuntimeConfig,
} from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor, type DatabaseTransaction } from "../db/index";
import {
  actionCards,
  agents,
  channels,
  externalAgentCardOrigins,
  messages,
  serverAgentMembers,
  users,
} from "../db/schema";
import { RefusalError } from "../lib/refusal";
import { actorRoleHasServerCapability, resolveActorContext } from "../lib/actorPermissions";
import { channelActorHasCapability, resolveChannelActorContext } from "../lib/channelActorPermissions";
import { addTraceEvent } from "../tracing/semanticTrace";
import { evaluateFeatureFlag } from "./featureFlagService";
import { assertAgentCapacityAvailable, CapacityLimitError, getServerBillingEntitlement, getServerBillingUsage } from "./planService";
import { assertAgentHandleAvailableInServer, isAgentHandleConfusableInServer, isAssistantReservedAgentHandle, PrincipalHandleConflictError } from "./principalHandleService";
import { DEFAULT_EXTERNAL_AGENT_CAPABILITIES, mintAgentCredential } from "./agentCredentialService";
import { AGENT_CREDENTIAL_LIMIT_REACHED_CODE, AGENT_CREDENTIAL_MINT_RATE_LIMITED_CODE, enforceAgentCredentialMintRate } from "./agentCredentialMintLimits";
import { recordIntegrationAuditEvent } from "./integrationAuditService";
import { DeviceSessionRevokedError, lockLiveSessionFamily } from "./sessionService";
import { assertActionCardNotExpired } from "./actionCardExpiry";
import { ActionCardConfirmationRequiredError, lockActionCardSourceInTransaction } from "./actionCardConversionService";
import { actionCardPresentationFor, storedActionCardSpecNames } from "./actionCardPresentation";
import * as productEventsService from "./productEventsService";
import * as channelService from "./channelService";
import * as agentService from "./agentService";

type Agent = Awaited<ReturnType<typeof agentService.createAgent>>;

/** Whether the card is on for this server (`agent_create_external_card_v0`, off by default). A failed read is off. */
export async function isAgentCreateExternalCardEnabled(serverId: string): Promise<boolean> {
  try {
    return (await evaluateFeatureFlag({ key: AGENT_CREATE_EXTERNAL_CARD_FEATURE_FLAG_KEY, serverId })).enabled;
  } catch (err) {
    console.warn("[external-agent-card] flag evaluation failed; reading it as off", err instanceof Error ? err.message : err);
    return false;
  }
}

/** The runtime config every external agent is created with (routes/agents.ts buildExternalAgentCreateInput's). */
export function externalAgentRuntimeConfig(): RuntimeConfig {
  return hydrateRuntimeConfig({
    runtime: EXTERNAL_AGENT_RUNTIME_ID,
    model: EXTERNAL_AGENT_RUNTIME_MODEL,
    runtimeConfig: {
      version: RUNTIME_CONFIG_VERSION,
      runtime: EXTERNAL_AGENT_RUNTIME_ID,
      model: { kind: "preset", id: EXTERNAL_AGENT_RUNTIME_MODEL },
      mode: { kind: "default" },
      reasoningEffort: null,
      envVars: null,
    },
    reasoningEffort: null,
    envVars: null,
  });
}

/** A prepare or confirm refusal, in the card routes' error shape (actionCardsService.ActionCardError's fields). */
export class ExternalAgentCardError extends Error {
  readonly status: number;
  readonly code: string;
  readonly suggestedNextAction?: string;
  constructor(status: number, code: string, message: string, suggestedNextAction?: string) {
    super(message);
    this.name = "ExternalAgentCardError";
    this.status = status;
    this.code = code;
    if (suggestedNextAction) this.suggestedNextAction = suggestedNextAction;
  }
}

// ---------------------------------------------------------------------------
// Prepare
// ---------------------------------------------------------------------------

/**
 * What prepare checks of the card itself, before it is posted (ruling 5: no
 * seat, no card). The name as createAgent will check it (its rules, not
 * reserved, not taken, not confusable), and a free seat. Confirm checks both
 * again under the create lock; this only refuses early, with the reason.
 */
export async function assertExternalAgentCardPreparable(serverId: string, action: AgentCreateExternalAction): Promise<void> {
  const name = action.name.trim();
  const nameError = validateAgentName(name, "name");
  if (nameError) throw new ExternalAgentCardError(422, "INVALID_NAME", nameError, "Choose another name for the agent.");
  if (isAssistantReservedAgentHandle(name)) {
    throw new ExternalAgentCardError(422, "INVALID_NAME", "Names ending in -assistant are reserved.", "Choose another name for the agent.");
  }
  const db = getDb();
  try {
    await assertAgentHandleAvailableInServer(db, serverId, name);
  } catch (err) {
    if (err instanceof PrincipalHandleConflictError) {
      throw new ExternalAgentCardError(409, "NAME_TAKEN", `@${name} is already taken on this server.`, "Choose another name for the agent.");
    }
    throw err;
  }
  if (await isAgentHandleConfusableInServer(db, serverId, name)) {
    throw new ExternalAgentCardError(409, "NAME_CONFUSABLE", `@${name} is too similar to an agent's or a member's name here.`, "Choose a name that doesn't read like someone else's.");
  }
  const entitlement = await getServerBillingEntitlement(db, serverId);
  const usage = await getServerBillingUsage(db, serverId, entitlement.pricing);
  try {
    assertAgentCapacityAvailable(entitlement, usage);
  } catch (err) {
    if (err instanceof CapacityLimitError) {
      throw new ExternalAgentCardError(
        409,
        "SEATS_EXHAUSTED",
        "This server has no free agent seat, so the agent can't be created.",
        "Tell a server owner the server needs another agent seat; prepare the card again once there is one.",
      );
    }
    throw err;
  }
}

/** The channels a card may name: a server's channel or private channel, not a DM, a thread or a shared (joint) channel. */
export async function assertExternalAgentCardChannel(serverId: string, channelId: string, ref: string): Promise<void> {
  const [channel] = await getDb().select({ type: channels.type, serverId: channels.serverId })
    .from(channels).where(and(eq(channels.id, channelId), isNull(channels.deletedAt))).limit(1);
  if (!channel || channel.serverId !== serverId || (channel.type !== "channel" && channel.type !== "private")) {
    throw new ExternalAgentCardError(422, "INVALID_HANDLE", `channels: ${ref} is not a channel of this server the new agent can join (not a DM, a thread or a shared channel).`);
  }
}

/**
 * In prepare's transaction, before the card is posted: at most
 * AGENT_CREATE_EXTERNAL_MAX_PENDING_PER_AGENT of this agent's cards wait for
 * a person (prepared, not past the 30-day rule). Under the agent's own lock,
 * so two prepares can't both pass at the cap.
 */
export async function assertExternalAgentCardBudget(tx: DatabaseExecutor, requesterAgentId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`external-agent-card-budget:${requesterAgentId}`}, 0))`);
  const [open] = await tx.select({ n: count() }).from(actionCards).where(and(
    eq(actionCards.requesterAgentId, requesterAgentId),
    eq(actionCards.actionType, "agent:create_external"),
    eq(actionCards.state, "prepared"),
    gte(actionCards.createdAt, new Date(Date.now() - ACTION_CARD_EXPIRY_MS)),
  ));
  if ((open?.n ?? 0) >= AGENT_CREATE_EXTERNAL_MAX_PENDING_PER_AGENT) {
    throw new ExternalAgentCardError(
      409,
      "TOO_MANY_PENDING",
      `You already have ${AGENT_CREATE_EXTERNAL_MAX_PENDING_PER_AGENT} external agent cards waiting for a person.`,
      "Wait for a person to confirm or close one, or withdraw one you no longer need, before preparing another.",
    );
  }
}

// ---------------------------------------------------------------------------
// Confirm
// ---------------------------------------------------------------------------

export interface ConfirmExternalAgentCardInput {
  serverId: string;
  messageId: string;
  userId: string;
  /** The person's web sign-in (sessionService.webSessionFamilyOf); a claimed key records it. */
  webSessionFamilyId: string | null;
  body: CreateExternalAgentFromCardRequest;
}

export interface ConfirmedExternalAgentCard {
  agent: Agent;
  metadata: ActionCardMetadata;
  /** The channels it joined, as they are now (for the membership notices after commit). */
  joinedChannels: Array<NonNullable<Awaited<ReturnType<typeof channelService.getChannel>>>>;
  /** The card's carrier row id (emitActionCardMessageUpdated). */
  messageId: string;
  result: Extract<ActionCardResult, { kind: "external-agent" }>;
}

/**
 * Before the create: the card is an open `agent:create_external` card on this
 * server, the flag is on, and the confirm only tightens it (Tenny's review of
 * #18640, note 3): `runBy: "proposer"` only when the card's is, and
 * `channelIds` a subset of the card's channels. The caller has already
 * checked the person may see and operate the card and their second step.
 */
export function assertConfirmTightensCard(card: AgentCreateExternalAction, body: CreateExternalAgentFromCardRequest): void {
  const cardRunBy = card.runBy ?? "proposer";
  if (body.runBy === "proposer" && cardRunBy !== "proposer") {
    throw new ExternalAgentCardError(409, "CONFIRM_WIDENS_CARD", "The card asks for a person to run this agent; the dialog can't hand its login to the agent that proposed it.");
  }
  const allowed = new Set((card.channels ?? []).map((id) => id.toLowerCase()));
  const extra = body.channelIds.filter((id) => !allowed.has(id.toLowerCase()));
  if (extra.length > 0) {
    throw new ExternalAgentCardError(409, "CONFIRM_WIDENS_CARD", "The dialog can only keep or drop the channels the card names, not add others.");
  }
}

async function loadCardForConfirm(executor: DatabaseExecutor, messageId: string, serverId: string): Promise<{
  meta: ActionCardMetadata;
  channelId: string;
  cardId: string;
  requesterAgentId: string;
  state: string;
  /** action_cards.created_at: when it was prepared (assertActionCardNotExpired). */
  createdAt: Date;
  confirmationVersion: number;
  conversionJobId: string | null;
}> {
  const [row] = await executor.select({
    cardId: actionCards.id,
    state: actionCards.state,
    confirmationVersion: actionCards.confirmationVersion,
    conversionJobId: actionCards.conversionJobId,
    createdAt: actionCards.createdAt,
    actionType: actionCards.actionType,
    serverId: actionCards.serverId,
    requesterAgentId: actionCards.requesterAgentId,
    channelId: messages.channelId,
    actionMetadata: messages.actionMetadata,
  }).from(actionCards).innerJoin(messages, eq(messages.id, actionCards.messageId))
    .where(eq(actionCards.messageId, messageId)).limit(1);
  if (!row || row.serverId !== serverId) throw new ExternalAgentCardError(404, "NOT_FOUND", "Card message not found");
  if (row.actionType !== "agent:create_external" || !row.requesterAgentId) {
    throw new ExternalAgentCardError(409, "NOT_EXTERNAL_AGENT_CARD", "This card does not propose an external agent.");
  }
  const meta = row.actionMetadata as ActionCardMetadata | null;
  if (!meta || meta.kind !== "action-card" || meta.action.type !== "agent:create_external") {
    throw new ExternalAgentCardError(409, "NOT_EXTERNAL_AGENT_CARD", "This card does not propose an external agent.");
  }
  return {
    meta, channelId: row.channelId, cardId: row.cardId, requesterAgentId: row.requesterAgentId, state: row.state, createdAt: row.createdAt,
    confirmationVersion: row.confirmationVersion, conversionJobId: row.conversionJobId,
  };
}

/** The proposer may still be handed a login: on this server, not deleted, not paused. */
async function proposerStillOnServer(executor: DatabaseExecutor, serverId: string, agentId: string): Promise<boolean> {
  const [row] = await executor.select({ id: agents.id })
    .from(agents)
    .innerJoin(serverAgentMembers, and(eq(serverAgentMembers.agentId, agents.id), eq(serverAgentMembers.serverId, serverId)))
    .where(and(eq(agents.id, agentId), eq(agents.serverId, serverId), isNull(agents.deletedAt), isNull(agents.assistantPausedAt)))
    .limit(1);
  return Boolean(row);
}

/**
 * The confirm body for the card's own Create agent (`execute`, action-card.v1
 * schemaVersion 15): the card exactly as its agent proposed it (the name
 * without `@`, as the dialog sends it; its description, run-by and channels),
 * under the confirmation version the client drew, or the card's current one
 * when it sent none (refused 409 CONFIRMATION_VERSION_REQUIRED for a card a
 * channel conversion changed, as execute refuses it). confirmExternalAgentCard then checks it as any dialog
 * confirm: the card's version gate, its state, its 30 days.
 */
export async function externalAgentConfirmBodyFromCard(input: {
  messageId: string;
  serverId: string;
  expectedConfirmationVersion: number | undefined;
}): Promise<CreateExternalAgentFromCardRequest> {
  const card = await loadCardForConfirm(getDb(), input.messageId, input.serverId);
  const action = card.meta.action as AgentCreateExternalAction;
  // As execute's own gate: a card a channel conversion changed must be pressed with the version the client drew.
  if (input.expectedConfirmationVersion === undefined && card.conversionJobId !== null && card.confirmationVersion > 1) {
    throw new ActionCardConfirmationRequiredError();
  }
  return {
    expectedConfirmationVersion: input.expectedConfirmationVersion ?? card.confirmationVersion,
    name: action.name.trim().replace(/^@/, ""),
    ...(action.description?.trim() ? { description: action.description.trim() } : {}),
    runBy: action.runBy ?? "proposer",
    channelIds: [...(action.channels ?? [])],
  };
}

/** The card as stored once it is executed (execute's idempotent replay), else null. */
export async function executedExternalAgentCard(messageId: string, serverId: string): Promise<ActionCardMetadata | null> {
  const card = await loadCardForConfirm(getDb(), messageId, serverId);
  return card.state === "executed" ? card.meta : null;
}

/**
 * The person's confirm (POST /api/actions/:messageId/create-external-agent,
 * or the card's execute with externalAgentConfirmBodyFromCard; both through
 * routes/actions.ts confirmExternalAgentCardRoute). The route has checked that they may see and operate the card
 * (assertActionCardWritableByUser), their second step, and the flag. Throws
 * ExternalAgentCardError, an ActionCardError from the card checks, or
 * createAgent's errors (the route maps them as POST /api/agents does).
 */
export async function confirmExternalAgentCard(
  input: ConfirmExternalAgentCardInput,
  hooks: {
    /** The card's own checks inside the transaction (actionCardsService: visibility, type authority, not ended). */
    assertCardWritableInTransaction: (tx: DatabaseTransaction, card: { channelId: string }) => Promise<void>;
  },
): Promise<ConfirmedExternalAgentCard> {
  const { serverId, messageId, userId, body } = input;
  // The name as the person edited it, by createAgent's own rules, refused with
  // a code rather than createAgent's plain Error (a 500; Tenny, #64 73850d09).
  const nameError = validateAgentName(body.name.trim(), "name");
  if (nameError) throw new ExternalAgentCardError(422, "INVALID_NAME", nameError, "Choose another name for the agent.");
  const preflight = await loadCardForConfirm(getDb(), messageId, serverId);
  if (preflight.state !== "prepared") {
    throw new ExternalAgentCardError(409, "BAD_STATE", `Card is ${preflight.state}; it can't be confirmed.`);
  }
  // Past its 30 days the card is served `expired` and no longer counts toward
  // the proposer's pending budget, so it can't be confirmed either (409
  // ACTION_CARD_EXPIRED, as execute refuses it).
  assertActionCardNotExpired({ actionType: "agent:create_external", createdAt: preflight.createdAt });
  assertConfirmTightensCard(preflight.meta.action as AgentCreateExternalAction, body);
  const runBy = body.runBy;
  if (runBy === "proposer" && !await proposerStillOnServer(getDb(), serverId, preflight.requesterAgentId)) {
    throw new ExternalAgentCardError(409, "PROPOSER_GONE", "The agent that proposed this one is no longer on this server, so it can't be handed the login.");
  }
  const [confirmer] = await getDb().select({ name: users.name, displayName: users.displayName }).from(users).where(eq(users.id, userId)).limit(1);
  const confirmerName = confirmer ? confirmer.displayName || confirmer.name : null;

  let committed: Omit<ConfirmedExternalAgentCard, "agent"> | null = null;
  // The funnel's ScopeDB copy, written once the create commits.
  const afterCommit: Array<() => void> = [];
  const agent = await agentService.createAgent(serverId, body.name.trim(), {
    ...(body.description !== undefined ? { description: body.description } : {}),
    model: EXTERNAL_AGENT_RUNTIME_MODEL,
    runtime: EXTERNAL_AGENT_RUNTIME_ID,
    runtimeConfig: externalAgentRuntimeConfig(),
    creatorType: "user",
    creatorId: userId,
    // As POST /api/agents: `createAgents` re-checked under a share lock on the person's member row, inside the create lock.
    actorCapabilityFence: { userId, capability: "createAgents" },
    configChangeSource: "agents_route_create",
    // The card's conversion gate (frozen, reconfirm, version) before and inside the create.
    actionCardMessageId: messageId,
    actionCardConfirmationVersion: body.expectedConfirmationVersion,
    afterInsert: async (tx, created) => {
      // The card again, now under its source lock (createAgent's
      // assertActionCardWritableInTransaction took it): still open, still
      // this person's to operate.
      const card = await loadCardForConfirm(tx, messageId, serverId);
      if (card.state !== "prepared") {
        throw new ExternalAgentCardError(409, "BAD_STATE", `Card is ${card.state}; it can't be confirmed.`);
      }
      assertActionCardNotExpired({ actionType: "agent:create_external", createdAt: card.createdAt });
      await hooks.assertCardWritableInTransaction(tx, { channelId: card.channelId });
      assertConfirmTightensCard(card.meta.action as AgentCreateExternalAction, body);
      if (runBy === "proposer" && !await proposerStillOnServer(tx, serverId, card.requesterAgentId)) {
        throw new ExternalAgentCardError(409, "PROPOSER_GONE", "The agent that proposed this one is no longer on this server, so it can't be handed the login.");
      }

      // Each channel by its own add rule (ruling 2): one the person may not
      // add members to, or that is gone, is left out, not a refusal.
      const joinedIds: string[] = [];
      for (const channelId of [...new Set(body.channelIds.map((id) => id.toLowerCase()))]) {
        const [locked] = await tx.select({ id: channels.id, type: channels.type })
          .from(channels)
          .where(and(eq(channels.id, channelId), eq(channels.serverId, serverId), isNull(channels.deletedAt)))
          .for("update")
          .limit(1);
        if (!locked || (locked.type !== "channel" && locked.type !== "private")) continue;
        const context = await resolveChannelActorContext(serverId, channelId, "user", userId, tx);
        if (!context || !channelActorHasCapability(context, "addChannelMembers")) continue;
        if (await channelService.addAgent(channelId, created.id, { executor: tx })) joinedIds.push(channelId);
      }

      const now = new Date();
      const loginExpiresAt = runBy === "proposer" ? new Date(now.getTime() + EXTERNAL_AGENT_LOGIN_CLAIM_WINDOW_MS) : null;
      await tx.insert(externalAgentCardOrigins).values({
        agentId: created.id,
        serverId,
        cardMessageId: messageId,
        proposedByAgentId: card.requesterAgentId,
        confirmedByUserId: userId,
        confirmedByWebSessionFamilyId: input.webSessionFamilyId,
        runByAgentId: runBy === "proposer" ? card.requesterAgentId : null,
        createdAt: now,
        loginExpiresAt,
      });

      const result: Extract<ActionCardResult, { kind: "external-agent" }> = {
        kind: "external-agent",
        id: created.id,
        name: created.name,
        runBy,
        channelIds: joinedIds,
        ...(loginExpiresAt ? { login: "waiting" as const, loginClaimExpiresAt: loginExpiresAt.toISOString() } : {}),
      };
      const metadata: ActionCardMetadata = {
        ...card.meta,
        presentation: actionCardPresentationFor(card.meta.action, {
          result,
          names: storedActionCardSpecNames(card.meta.presentation),
          requesterAgentId: card.requesterAgentId,
          ...(card.meta.targetServerName ? { serverName: card.meta.targetServerName } : {}),
        }),
        state: "executed",
        executedAt: now.toISOString(),
        executedByUserId: userId,
        executedByUserName: confirmerName,
        result,
      };
      await tx.update(actionCards).set({
        state: "executed",
        executedAt: now,
        executedByUserId: userId,
        result: result as unknown as object,
        updatedAt: now,
      }).where(eq(actionCards.messageId, messageId));
      await tx.update(messages).set({ actionMetadata: metadata, updatedAt: now }).where(eq(messages.id, messageId));
      await productEventsService.recordActionCardEvent({
        cardId: card.cardId,
        eventType: "action_card.execute_success",
        actor: { type: "human", id: userId },
        source: "server",
        metadata: { action_type: "agent:create_external" },
        executor: tx,
        afterCommit,
      });
      committed = { metadata, joinedChannels: [], messageId, result };
    },
  });
  for (const effect of afterCommit) effect();
  const done = committed as Omit<ConfirmedExternalAgentCard, "agent"> | null;
  if (!done) throw new Error("external agent card: create committed without its card");
  // fanout-ok: at most AGENT_CREATE_EXTERNAL_MAX_CHANNELS (10) channels, the card's own limit
  const joinedChannels = (await Promise.all(done.result.channelIds.map((id) => channelService.getChannel(id))))
    .filter((channel): channel is NonNullable<typeof channel> => Boolean(channel));
  return { ...done, agent, joinedChannels };
}

// ---------------------------------------------------------------------------
// The login handoff: claim, cancel, redraw
// ---------------------------------------------------------------------------

type OriginRow = typeof externalAgentCardOrigins.$inferSelect;

/** Where a handoff stands now (a `waiting` past its window reads `expired`). Null: there is none (a person runs the agent). */
export function externalAgentLoginState(origin: Pick<OriginRow, "loginExpiresAt" | "loginClaimedAt" | "loginCancelledAt">, now: number = Date.now()): ExternalAgentLoginHandoffState | null {
  if (!origin.loginExpiresAt) return null;
  if (origin.loginClaimedAt) return "claimed";
  if (origin.loginCancelledAt) return "cancelled";
  return now > origin.loginExpiresAt.getTime() ? "expired" : "waiting";
}

const HANDOFF_NOT_FOUND = {
  code: "handoff_not_found",
  error: "No login of yours is waiting on that card.",
  suggestedNextAction: "Check the card id: the one in the card's result reply, or at least its first 8 characters. Only the agent the card hands the login to can claim it; if that isn't you, tell the person who confirmed it that they can sign the agent in from its page.",
} as const;

/**
 * A claim that answered `handoff_claimed` this soon after the successful claim
 * most likely lost the first answer (the key): traced as
 * `agents.credentials.claim_repeated` with the time since (Tenny, #62
 * 2e213965: no recovery in v1, count it instead).
 */
const CLAIM_REPEATED_TRACE_EVENT = "agents.credentials.claim_repeated";

function refusal(status: 404 | 409 | 429, code: string, error: string, suggestedNextAction: string, extra: { retryAfterSeconds?: number } = {}): RefusalError {
  return new RefusalError(status, { code, error, suggestedNextAction, ...extra });
}

/**
 * The agent's own handoff by the card's id or its first 8+ characters, under
 * FOR UPDATE. Only handoffs this agent runs are searched, so a card id of
 * another agent's (or none) is the same 404.
 */
async function lockOwnHandoff(tx: DatabaseExecutor, serverId: string, agentId: string, ref: string): Promise<OriginRow> {
  const normalized = ref.trim().toLowerCase();
  const prefix = normalized.replace(/-/g, "");
  if (!/^[0-9a-f-]+$/.test(normalized) || !/^[0-9a-f]{8,32}$/.test(prefix)) throw refusal(404, HANDOFF_NOT_FOUND.code, HANDOFF_NOT_FOUND.error, HANDOFF_NOT_FOUND.suggestedNextAction);
  const rows = await tx.select().from(externalAgentCardOrigins).where(and(
    eq(externalAgentCardOrigins.serverId, serverId),
    eq(externalAgentCardOrigins.runByAgentId, agentId),
    sql`replace(${externalAgentCardOrigins.cardMessageId}::text, '-', '') like ${`${prefix}%`}`,
  )).limit(2).for("update");
  if (rows.length > 1) {
    throw refusal(409, "ambiguous_card_id", `More than one of your cards has an id starting with ${normalized}.`, "Pass more characters of the card's id, or all of it.");
  }
  const [row] = rows;
  if (!row) throw refusal(404, HANDOFF_NOT_FOUND.code, HANDOFF_NOT_FOUND.error, HANDOFF_NOT_FOUND.suggestedNextAction);
  return row;
}

/** The agent's `cardOrigin` (shared ExternalAgentCardOrigin), or null when no card made it. */
export async function getExternalAgentCardOrigin(agentId: string, executor: DatabaseExecutor = getDb()): Promise<ExternalAgentCardOrigin | null> {
  const [row] = await executor.select({
    proposedByAgentId: externalAgentCardOrigins.proposedByAgentId,
    runByAgentId: externalAgentCardOrigins.runByAgentId,
    confirmedByUserId: externalAgentCardOrigins.confirmedByUserId,
    cardMessageId: externalAgentCardOrigins.cardMessageId,
  }).from(externalAgentCardOrigins).where(eq(externalAgentCardOrigins.agentId, agentId)).limit(1);
  return row ?? null;
}

export interface ClaimExternalAgentLoginInput {
  serverId: string;
  /** The calling agent (its own key, Agent API). */
  agentId: string;
  /** The card's message id or its first 8+ characters. */
  cardRef: string;
  io?: SocketServer | null;
}

/**
 * The proposer claims the new agent's login. Throws RefusalError with one of
 * EXTERNAL_AGENT_LOGIN_CLAIM_REFUSALS. On success the answer carries the raw
 * key: the caller sends it with Cache-Control no-store and records nothing of
 * it anywhere else.
 */
export async function claimExternalAgentLogin(input: ClaimExternalAgentLoginInput): Promise<ClaimExternalAgentLoginResponse> {
  const db = getDb();
  const peek = await db.transaction(async (tx) => lockOwnHandoff(tx, input.serverId, input.agentId, input.cardRef));
  if (!await isAgentCreateExternalCardEnabled(input.serverId)) {
    await redrawExternalAgentCard({ cardMessageId: peek.cardMessageId, io: input.io, refusal: { code: "feature_disabled", at: new Date().toISOString() } });
    throw refusal(409, "feature_disabled", "External agent cards are off on this server right now, so the login can't be claimed.", "Ask a server owner; the login can be claimed once they are on again, within its 24 hours.");
  }

  let expiredNow = false;
  let claimedBefore: Date | null = null;
  const outcome = await db.transaction(async (tx): Promise<ClaimExternalAgentLoginResponse | RefusalError> => {
    const origin = await lockOwnHandoff(tx, input.serverId, input.agentId, peek.cardMessageId);
    const state = externalAgentLoginState(origin);
    if (state === "claimed") {
      claimedBefore = origin.loginClaimedAt;
      return refusal(409, "handoff_claimed", "This login was already claimed; it is handed over only once.", "The key was in the answer to the first claim and is not shown again. If it was lost, tell the person who confirmed: they can issue a new key from the agent's page and revoke the first.");
    }
    if (state === "cancelled") return refusal(409, "handoff_cancelled", "A person cancelled this login before it was claimed.", "Ask them to sign the agent in from its page, or to confirm a new card.");
    if (state === "expired" || state === null) {
      expiredNow = state === "expired";
      return refusal(409, "handoff_expired", "This login was not claimed within 24 hours of the confirm, so it can't be claimed now.", "Ask a person to sign the agent in from its page.");
    }
    if (!await proposerStillOnServer(tx, input.serverId, input.agentId)) {
      return refusal(409, "proposer_not_on_server", "You are no longer an active agent on this server, so the login can't be handed to you.", "Tell the person who confirmed: they can sign the agent in from its page.");
    }
    const [created] = await tx.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, origin.agentId), isNull(agents.deletedAt))).limit(1);
    if (!created) return agentDeletedRefusal();
    // The key is issued on the confirming person's authority: they are still a
    // person here (not retired: account deletion keeps their member row) who may create agents.
    const confirmerId = origin.confirmedByUserId;
    const [confirmer] = confirmerId
      ? await tx.select({ retiredAt: users.retiredAt }).from(users).where(eq(users.id, confirmerId)).limit(1)
      : [];
    const confirmerRole = confirmerId && confirmer && !confirmer.retiredAt
      ? (await resolveActorContext(input.serverId, "user", confirmerId, tx)).serverRole
      : null;
    if (!confirmerId || !actorRoleHasServerCapability(confirmerRole, "createAgents")) {
      return refusal(409, "confirmer_lost_access", "The person who confirmed this card can no longer create agents on this server, so the login can't be issued.", "Tell them: someone who can create agents here can sign the agent in from its page, or confirm a new card for you.");
    }
    // And the sign-in they confirmed from is live: a key issued from it is
    // revoked with it. Fails closed: a confirm that recorded no web sign-in
    // (any session but a person's own web one, or a legacy token with no
    // family: sessionService.webSessionFamilyOf) has no sign-in to check or
    // to revoke the key with, so no key is issued from it.
    const confirmerSignedOut = refusal(409, "confirmer_signed_out", "The person who confirmed this card has signed out of where they confirmed it, so the login can't be issued.", "Tell them: they can sign the agent in from its page, or confirm a new card for you.");
    if (!origin.confirmedByWebSessionFamilyId) return confirmerSignedOut;
    try {
      await lockLiveSessionFamily(tx, origin.confirmedByWebSessionFamilyId, confirmerId);
    } catch (err) {
      if (err instanceof DeviceSessionRevokedError) return confirmerSignedOut;
      throw err;
    }
    // The confirmer's mint budget, spent only now that a key is about to be
    // minted (Tenny, #64 73850d09): a refused claim, however often repeated,
    // spends none of it.
    try {
      await enforceAgentCredentialMintRate({ userId: confirmerId, agentId: origin.agentId });
    } catch (err) {
      if (err instanceof RefusalError && err.refusal.code === AGENT_CREDENTIAL_MINT_RATE_LIMITED_CODE) {
        const retryAfterSeconds = err.refusal.retryAfterSeconds;
        const wait = retryAfterSeconds ? `${Math.max(1, Math.ceil(retryAfterSeconds / 60))} minutes` : "a few minutes";
        return refusal(429, "mint_rate_limited", "Too many agent keys were issued in the confirming person's name in the last 10 minutes, so the login can't be issued right now.", `Wait ${wait}, then claim again; the login stays waiting until its 24 hours are up.`, retryAfterSeconds ? { retryAfterSeconds } : {});
      }
      throw err;
    }
    let minted: Awaited<ReturnType<typeof mintAgentCredential>>;
    try {
      minted = await mintAgentCredential({
        agentId: origin.agentId,
        scopes: [...DEFAULT_EXTERNAL_AGENT_CAPABILITIES],
        issuedVia: "human",
        createdByUserId: confirmerId,
        issuedByWebSessionFamilyId: origin.confirmedByWebSessionFamilyId,
        requireExternalRuntime: true,
        deliveredToAgentId: input.agentId,
        name: "Claimed from an external agent card",
      }, { executor: tx });
    } catch (err) {
      // The agent deleted between the check above and the mint's own lock.
      if (err instanceof Error && err.message === "agent_missing") return agentDeletedRefusal();
      if (err instanceof RefusalError && err.refusal.code === AGENT_CREDENTIAL_LIMIT_REACHED_CODE) {
        return refusal(409, "agent_key_limit_reached", "The new agent already holds the most keys a person may issue it, so another can't be issued.", "Tell the person who confirmed: revoke an unused key on the agent's page, then claim again within the 24 hours.");
      }
      throw err;
    }
    await tx.update(externalAgentCardOrigins).set({
      loginClaimedAt: new Date(),
      loginCredentialId: minted.credentialId,
    }).where(eq(externalAgentCardOrigins.agentId, origin.agentId));
    // Ids and scopes only: never the key, its prefix or its hash.
    await recordIntegrationAuditEvent({
      serverId: minted.serverId,
      eventType: "agent_credential.issued",
      outcome: "success",
      source: "action_card",
      actor: { type: "agent", id: input.agentId },
      subject: { type: "agent", id: minted.agentId },
      target: { type: "agent_credential", id: minted.credentialId },
      metadata: {
        agentId: minted.agentId,
        credentialId: minted.credentialId,
        scopes: minted.scopes,
        issuedVia: minted.issuedVia,
        deliveredToAgentId: input.agentId,
        cardMessageId: origin.cardMessageId,
      },
    }, tx);
    return {
      credentialId: minted.credentialId,
      apiKey: minted.apiKey,
      scopes: minted.scopes,
      agentId: minted.agentId,
      agentName: minted.agentName,
      serverId: minted.serverId,
    };
  });
  if (outcome instanceof RefusalError) {
    const code = outcome.refusal.code;
    const firstClaimAt = claimedBefore as Date | null;
    if (code === "handoff_claimed" && firstClaimAt) {
      addTraceEvent(CLAIM_REPEATED_TRACE_EVENT, {
        agent_id: peek.agentId,
        server_id: input.serverId,
        proposer_agent_id: input.agentId,
        since_claim_ms: Math.max(0, Date.now() - firstClaimAt.getTime()),
      });
    }
    // The card says why (Tenny, #64 55b650be): expired as its own state, the rest as `loginRefusal`.
    if (expiredNow) await redrawExternalAgentCard({ cardMessageId: peek.cardMessageId, io: input.io });
    else if (code && isExternalAgentLoginCardRefusal(code)) {
      await redrawExternalAgentCard({ cardMessageId: peek.cardMessageId, io: input.io, refusal: { code, at: new Date().toISOString() } });
    }
    throw outcome;
  }
  // Ids only (Tenny's note 4 on #18640): the answer's key goes nowhere else.
  addTraceEvent("agents.credentials.claimed_from_card", {
    agent_id: outcome.agentId,
    server_id: outcome.serverId,
    credential_id: outcome.credentialId,
    delivered_to_agent_id: input.agentId,
    scopes_count: outcome.scopes.length,
  });
  await redrawExternalAgentCard({ cardMessageId: peek.cardMessageId, io: input.io });
  return outcome;
}

function agentDeletedRefusal(): RefusalError {
  return refusal(409, "agent_deleted", "The agent this card created was deleted, so it has no login to claim.", "Tell the person who confirmed: if the agent is still needed, they can confirm a new card for you.");
}

/**
 * The person who confirmed, or a server owner/admin, cancels a waiting login,
 * by the card (POST /api/actions/:messageId/external-agent-login/cancel) or by
 * the new agent (POST /api/agents/:id/external-agent-login/cancel, its page).
 * It depends only on the handoff, never on seeing the card's conversation
 * (Tenny, #64 73850d09): an admin cancels a card confirmed in a DM they can't
 * read, or one whose conversation is gone. The agent stays. Works with the
 * flag off (it only narrows). Idempotent: an already-cancelled one answers as
 * it is. Throws RefusalError: 404 `handoff_not_found` (no handoff there, or
 * this person may not cancel it: the same answer, so nobody learns of a
 * handoff they can't act on), 409 `handoff_claimed` / `handoff_expired`.
 */
export async function cancelExternalAgentLogin(input: {
  serverId: string;
  userId: string;
  io?: SocketServer | null;
} & ({ messageId: string } | { agentId: string })): Promise<{ state: ExternalAgentLoginHandoffState; alreadyCancelled: boolean; agentId: string; cardMessageId: string }> {
  const ref = "messageId" in input ? input.messageId : input.agentId;
  const notFound = () => refusal(404, HANDOFF_NOT_FOUND.code, "No login handoff you can cancel is waiting there.", "Check the card or the agent: only the person who confirmed the card or a server owner or admin can cancel its login.");
  if (!UUID_PATTERN.test(ref)) throw notFound();
  const out = await getDb().transaction(async (tx) => {
    const [origin] = await tx.select().from(externalAgentCardOrigins).where(and(
      "messageId" in input ? eq(externalAgentCardOrigins.cardMessageId, input.messageId) : eq(externalAgentCardOrigins.agentId, input.agentId),
      eq(externalAgentCardOrigins.serverId, input.serverId),
    )).limit(1).for("update");
    if (!origin || !origin.loginExpiresAt) throw notFound();
    if (!await mayCancelExternalAgentLogin(tx, input.serverId, input.userId, origin)) throw notFound();
    const ids = { agentId: origin.agentId, cardMessageId: origin.cardMessageId };
    const state = externalAgentLoginState(origin);
    if (state === "cancelled") return { state, alreadyCancelled: true, ...ids };
    if (state === "claimed") throw refusal(409, "handoff_claimed", "This login was already claimed, so there is nothing to cancel.", "Revoke the key from the agent's page instead.");
    if (state === "expired") throw refusal(409, "handoff_expired", "This login was not claimed within 24 hours and can't be claimed now.", "Nothing to cancel: sign the agent in from its page if it's still needed.");
    await tx.update(externalAgentCardOrigins).set({
      loginCancelledAt: new Date(),
      loginCancelledByUserId: input.userId,
    }).where(eq(externalAgentCardOrigins.agentId, origin.agentId));
    return { state: "cancelled" as const, alreadyCancelled: false, ...ids };
  });
  if (!out.alreadyCancelled) await redrawExternalAgentCard({ cardMessageId: out.cardMessageId, io: input.io });
  return out;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Who may cancel a handoff: the person who confirmed it, or an owner/admin of its server. */
async function mayCancelExternalAgentLogin(
  executor: DatabaseExecutor,
  serverId: string,
  userId: string,
  origin: Pick<OriginRow, "confirmedByUserId">,
): Promise<boolean> {
  if (origin.confirmedByUserId === userId) return true;
  const role = (await resolveActorContext(serverId, "user", userId, executor)).serverRole;
  return role === "owner" || role === "admin";
}

/**
 * The agent's `cardOrigin` as the agent page shows it to this person: where
 * the login handoff stands (`loginState`, a `waiting` past its window as
 * `expired`; null when a person signs it in), its deadline, and whether this
 * person may cancel it now (`canCancelLogin`: waiting, and they confirmed it
 * or are an owner/admin). Null when no card made the agent.
 */
export async function getExternalAgentCardOriginForViewer(agentId: string, viewer: { serverId: string; userId: string | null }): Promise<ExternalAgentCardOriginView | null> {
  const db = getDb();
  const [row] = await db.select().from(externalAgentCardOrigins).where(eq(externalAgentCardOrigins.agentId, agentId)).limit(1);
  if (!row) return null;
  const loginState = externalAgentLoginState(row);
  const canCancelLogin = loginState === "waiting" && viewer.userId !== null
    && await mayCancelExternalAgentLogin(db, viewer.serverId, viewer.userId, row);
  return {
    proposedByAgentId: row.proposedByAgentId,
    runByAgentId: row.runByAgentId,
    confirmedByUserId: row.confirmedByUserId,
    cardMessageId: row.cardMessageId,
    loginState,
    loginClaimExpiresAt: row.loginExpiresAt ? row.loginExpiresAt.toISOString() : null,
    canCancelLogin,
  };
}

/**
 * Rewrite the card's result login line from the origin row (claimed,
 * cancelled, expired), under the card's source lock, then push it to open
 * clients. With `refusal` (a claim just refused for one of
 * EXTERNAL_AGENT_LOGIN_CARD_REFUSALS) on a login still waiting, the result
 * also records it as `loginRefusal`, so the card says why the handoff failed
 * (only when its code differs from the one recorded); a login no longer
 * waiting drops it. Nothing when the card is not an
 * executed `agent:create_external` card or already says so. Never throws: the
 * handoff (or the refusal) already committed.
 */
export async function redrawExternalAgentCard(input: {
  cardMessageId: string;
  io?: SocketServer | null;
  refusal?: { code: ExternalAgentLoginCardRefusal; at: string };
}): Promise<void> {
  try {
    const written = await getDb().transaction(async (tx) => {
      await lockActionCardSourceInTransaction(tx, input.cardMessageId);
      const [row] = await tx.select({ state: actionCards.state, actionMetadata: messages.actionMetadata })
        .from(actionCards).innerJoin(messages, eq(messages.id, actionCards.messageId))
        .where(and(eq(actionCards.messageId, input.cardMessageId), eq(actionCards.actionType, "agent:create_external")))
        .limit(1);
      const meta = row?.actionMetadata as ActionCardMetadata | null | undefined;
      if (!row || row.state !== "executed" || !meta || meta.result?.kind !== "external-agent") return false;
      const [origin] = await tx.select().from(externalAgentCardOrigins)
        .where(eq(externalAgentCardOrigins.cardMessageId, input.cardMessageId)).limit(1);
      const login = origin ? externalAgentLoginState(origin) : null;
      if (!login) return false;
      // The same refusal again keeps the first one as it is: a proposer retrying
      // a refused claim neither rewrites the card nor pushes it (Tenny, #64 73850d09).
      const stored = meta.result.loginRefusal;
      const loginRefusal = login === "waiting"
        ? (input.refusal && input.refusal.code !== stored?.code ? input.refusal : stored)
        : undefined;
      if (meta.result.login === login && meta.result.loginRefusal?.code === loginRefusal?.code && meta.result.loginRefusal?.at === loginRefusal?.at) return false;
      const { loginRefusal: _previous, ...rest } = meta.result;
      const result = { ...rest, login, ...(loginRefusal ? { loginRefusal } : {}) };
      const next: ActionCardMetadata = {
        ...meta,
        presentation: actionCardPresentationFor(meta.action, {
          result,
          names: storedActionCardSpecNames(meta.presentation),
          ...(meta.requesterAgentId ? { requesterAgentId: meta.requesterAgentId } : {}),
          ...(meta.targetServerName ? { serverName: meta.targetServerName } : {}),
        }),
        result,
      };
      const now = new Date();
      await tx.update(actionCards).set({ result: result as unknown as object, updatedAt: now }).where(eq(actionCards.messageId, input.cardMessageId));
      await tx.update(messages).set({ actionMetadata: next, updatedAt: now }).where(eq(messages.id, input.cardMessageId));
      return true;
    });
    if (written && input.io) {
      const { emitActionCardMessageUpdated } = await import("./actionCardsService");
      await emitActionCardMessageUpdated(input.io, { id: input.cardMessageId });
    }
  } catch (err) {
    console.error("[external-agent-card] failed to redraw the card:", err instanceof Error ? err.message : "unknown error");
  }
}
