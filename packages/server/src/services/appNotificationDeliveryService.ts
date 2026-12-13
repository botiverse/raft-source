import { primaryJobReady } from "../db/primaryAvailability";
import { createHmac, randomUUID } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { createPinnedNetworkLookup, pickPinnedNetworkAddress } from "@botiverse/raft-shared/src/publicNetworkAddress";
import {
  recordAppOutboundFetchRefusal,
  transportRefusalReason,
  type AppOutboundFetchContext,
  type AppOutboundFetchRefusalReason,
} from "./appOutboundRefusals";
import {
  appNotificationEventSpec,
  clearClockInterval,
  clearClockTimeout,
  currentDate,
  formatTraceparent,
  noopTracer,
  parseTraceparent,
  setClockInterval,
  setClockTimeout,
  standardWebhookSecret,
  type AppNotificationSubjectType,
  type TraceAttributes,
  type Tracer,
} from "@botiverse/raft-shared";
import { and, asc, eq, inArray, isNull, lt, lte, not, or, sql } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import { standardWebhookHeaders } from "../lib/standardWebhooks";
import { afterAmbientTransaction } from "../db/ambientTransaction";
import { addTraceEvent, getCurrentTraceContext, withTraceChildSpan, withTraceRoot } from "../tracing/semanticTrace";
import {
  agents,
  channels,
  computers,
  notificationDeliveries,
  notificationDeliveryAttempts,
  notificationEvents,
  notificationRecipients,
  oauthAccessTokens,
  oauthAppWebhookConfigs,
  oauthClientInstalls,
  oauthClients,
  servers,
  type AppInstallationRemovalReason,
} from "../db/schema";
import {
  ACCOUNT_MODE_SERVER_INFO_EVENTS,
  APP_OUTBOUND_EVENT_GROUPS,
  APP_OWN_MEMBER_EVENTS,
  accountModeServerInfoInScope,
  appOutboundEventRequiredGroups,
  computeEffectiveAppOutboundAuthority,
  type AppInstallationEventType,
  type AppOutboundEventType,
  type AppOutboundGroup,
} from "./appOutboundPermissionService";
import {
  AppWebhookConfigError,
  decryptAppWebhookSigningSecret,
  isPublicWebhookAddress,
} from "./appWebhookConfigService";
import { oauthClientIsUserManagedPredicate } from "./oauthClientManagementPolicy";
import {
  accountModeServerInfoEligible,
  deriveAppMemberRef,
  inAppAgentDirectory,
} from "./appOutboundProjectionService";
import { agentFindableBy } from "./agentMemberListPolicy";
import { responseRequestId } from "./externalRequestCorrelation";
import { evaluateAccountLoginGate } from "./oauthAccountLogin";
import { appCardExecutorKnownForEvent, endAppCardExecutorsOnLeave } from "./appCardExecutors";
import {
  isMemberRemoval,
  ownMemberEventForDelivery,
  ownMemberEventView,
  signedInForOwnMemberEvents,
  takesOwnMemberEvent,
  type OwnMemberEventInstallation,
} from "./appOwnMemberEvents";

/**
 * The App's own installation is gone (emitAppInstallationRemovedEvent). Not
 * in the shared event registry on purpose: it is never declared, approved or
 * subscribed to, and goes to the App, not to an installation.
 */
export const APP_INSTALLATION_REMOVED_EVENT = "installation.removed";

const DELIVERY_LOCK_TIMEOUT_MS = 2 * 60 * 1000;
const DELIVERY_TIMEOUT_MS = 10_000;
const DELIVERY_BATCH_SIZE = 25;
const MAX_DELIVERY_ATTEMPTS = 6;
// The first retry is short: membership events drive access suspension in the
// receiving app, so a single transient failure should not cost a minute.
const RETRY_DELAYS_MS = [10_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 12 * 60 * 60_000];
const SAFE_PROVENANCE_KEYS = new Set([
  "actor_type",
  "source",
  "changed_fields",
  "principal_type",
  "reason",
  "role",
  "previous_role",
  "outage_occurrence_id",
  "recovery_for_event_id",
]);
const SAFE_UUID_PROVENANCE_KEYS = new Set(["outage_occurrence_id", "recovery_for_event_id"]);

/**
 * The traceparent of the span active where an event is written (the change
 * that produced it), stored on the event so each delivery attempt's span can
 * name it. Null outside any span.
 */
function enqueueTraceparent(): string | null {
  const context = getCurrentTraceContext();
  return context ? formatTraceparent(context) : null;
}

export type WebhookPost = (input: {
  endpointUrl: string;
  body: string;
  headers: Record<string, string>;
  timeoutMs: number;
  /** Who it is for, on the refusal log line (appOutboundRefusals.ts). */
  context?: AppOutboundFetchContext;
}) => Promise<WebhookPostResponse>;

/** `requestId`: the receiver's own request id header, when it sent one (see externalRequestCorrelation). */
/**
 * Where the POST's time went, in ms from the start of the call (DNS lookup
 * included). connect/tls are absent when an idle keep-alive socket was reused.
 */
export type WebhookPostTiming = {
  dnsMs: number;
  connectMs?: number;
  tlsMs?: number;
  ttfbMs?: number;
  socketReused: boolean;
};
export type WebhookPostResponse = { status: number; retryAfter?: string; requestId?: string; timing?: WebhookPostTiming };

let scheduledDrain: (() => void) | null = null;

export class AppNotificationDeliveryError extends Error {}

/**
 * A POST that failed after it started, with the phases that completed first.
 * A timeout records where it stopped: before the connection was up (TCP or
 * TLS never finished) or while waiting for the response's first byte. Without
 * this a receiver that accepts the connection and then never answers looks
 * exactly like one that cannot be reached. The phase goes to traces only: the
 * error code stays `timeout`, because external agents read it as `lastError`.
 */
export class WebhookPostError extends Error {
  constructor(
    readonly original: unknown,
    readonly timing: WebhookPostTiming,
    readonly timeoutPhase: "connect" | "response" | null,
  ) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "WebhookPostError";
  }
}

function boundedError(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.slice(0, 500);
}

export function appWebhookDeliveryErrorCode(error: unknown): string {
  if (error instanceof WebhookPostError) {
    return error.timeoutPhase ? "timeout" : appWebhookDeliveryErrorCode(error.original);
  }
  if (error instanceof AppNotificationDeliveryError) return "ssrf_blocked";
  if (error instanceof AppWebhookConfigError) return "configuration_error";
  const code = error && typeof error === "object" && "code" in error
    ? String(error.code).toUpperCase()
    : "";
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns_error";
  if (code.startsWith("CERT_") || code.startsWith("ERR_TLS")
    || code.startsWith("DEPTH_") || code.startsWith("UNABLE_TO_VERIFY")) return "tls_error";
  if (code === "ETIMEDOUT" || message.includes("timed out")) return "timeout";
  return "network_error";
}

function sanitizeProvenance(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (!SAFE_PROVENANCE_KEYS.has(key)) continue;
    if (key === "changed_fields") {
      if (Array.isArray(value) && value.every((item) => typeof item === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(item))) {
        safe[key] = [...new Set(value)].sort();
      }
      continue;
    }
    if (SAFE_UUID_PROVENANCE_KEYS.has(key)) {
      if (typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
        safe[key] = value.toLowerCase();
      }
      continue;
    }
    if (typeof value === "string" && /^[a-z][a-z0-9_.-]{0,63}$/.test(value)) safe[key] = value;
  }
  return safe;
}

function includesAll(haystack: readonly string[], needles: readonly string[]): boolean {
  const values = new Set(haystack);
  return needles.every((value) => values.has(value));
}

// The shared pinning helpers (`@botiverse/raft-shared/src/publicNetworkAddress`), under their server names.
export const pickPinnedWebhookAddress = pickPinnedNetworkAddress;
export const createAppWebhookPinnedLookup = createPinnedNetworkLookup;

/**
 * Which of these agent ids are personal assistants. An assistant is found only
 * by its owner (agentFindableBy), so no App is told it exists: no member event
 * and no agent event names one. The row keeps its owner after deletion, so
 * this holds for a removal too.
 */
async function personalAssistantIdsAmong(agentIds: readonly string[], executor: DatabaseExecutor): Promise<Set<string>> {
  if (agentIds.length === 0) return new Set();
  const rows = await executor.select({ id: agents.id }).from(agents)
    .where(and(inArray(agents.id, [...agentIds]), sql`not ${agentFindableBy({})}`));
  return new Set(rows.map((row) => row.id));
}

/**
 * A member event's subject. The member is gone by the time a removal is
 * delivered, so visibility is the Server's, not the principal's. A Server
 * deletion announces its members' removal after the tombstone is set.
 */
async function memberEventIsVisible(input: {
  serverId: string;
  subjectId: string;
  provenance?: Record<string, unknown>;
}, executor: DatabaseExecutor): Promise<boolean> {
  const [row] = await executor.select({ id: servers.id }).from(servers)
    .where(input.provenance?.reason === "server_deleted"
      ? eq(servers.id, input.serverId)
      : and(eq(servers.id, input.serverId), isNull(servers.deletedAt)))
    .limit(1);
  if (!row) return false;
  // At delivery: an event about an agent member is never about a personal assistant.
  if (input.provenance?.principal_type === "agent") {
    return (await personalAssistantIdsAmong([input.subjectId], executor)).size === 0;
  }
  return true;
}

/**
 * `agent.removed`'s subject: an Agent of this live Server that is out of its
 * Agent directory (inAppAgentDirectory) now. One back in it by the time the
 * delivery is sent (a re-added App Bot) is not told as removed, so the event
 * never contradicts the agent read. Never a personal assistant, which is
 * never in the directory (agentFindableBy, as personalAssistantIdsAmong).
 */
async function agentRemovedIsVisible(input: { serverId: string; subjectId: string }, executor: DatabaseExecutor): Promise<boolean> {
  const [row] = await executor.select({ id: agents.id }).from(agents)
    .innerJoin(servers, eq(servers.id, agents.serverId))
    .where(and(
      eq(agents.id, input.subjectId),
      eq(agents.serverId, input.serverId),
      isNull(servers.deletedAt),
      agentFindableBy({}),
      not(inAppAgentDirectory()),
    )).limit(1);
  return !!row;
}

/**
 * Whether the event's subject is visible with these groups. `recipient`: the
 * installation it is for, when there is one; only that lets a Server subject
 * be seen without `server` (accountModeServerInfoEligible).
 */
async function eventSubjectIsVisible(input: {
  serverId: string;
  eventType: string;
  subjectType: string;
  subjectId: string | null;
  groups: readonly AppOutboundGroup[];
  provenance?: Record<string, unknown>;
  recipient?: { clientId: string; serverId: string };
}, executor: DatabaseExecutor): Promise<boolean> {
  if (!input.subjectId) return false;
  if (input.subjectType === "member") {
    // Without `server`, only a person's own membership events, decided by
    // ownMemberEventForDelivery, which also needs memberEventIsVisible.
    return input.groups.includes("server") && memberEventIsVisible({ ...input, subjectId: input.subjectId }, executor);
  }
  if (input.subjectType === "server") {
    if (input.subjectId !== input.serverId) return false;
    if (!input.groups.includes("server")
      && !(input.recipient && await accountModeServerInfoEligible(input.recipient, executor))) return false;
    const [row] = await executor.select({ id: servers.id }).from(servers)
      .where(and(eq(servers.id, input.subjectId), isNull(servers.deletedAt))).limit(1);
    return !!row;
  }
  if (input.subjectType === "agent") {
    if (!input.groups.includes("agent")) return false;
    if (input.eventType === "agent.removed") return agentRemovedIsVisible({ ...input, subjectId: input.subjectId }, executor);
    // A personal assistant is found only by its owner (agentFindableBy): never by an App.
    const [row] = await executor.select({ id: agents.id }).from(agents)
      .where(and(
        eq(agents.id, input.subjectId),
        eq(agents.serverId, input.serverId),
        isNull(agents.deletedAt),
        agentFindableBy({}),
      )).limit(1);
    return !!row;
  }
  if (input.subjectType === "channel") {
    if (!input.groups.includes("channel")) return false;
    const [row] = await executor.select({ id: channels.id }).from(channels)
      .where(and(
        eq(channels.id, input.subjectId),
        eq(channels.serverId, input.serverId),
        eq(channels.type, "channel"),
        isNull(channels.deletedAt),
      )).limit(1);
    return !!row;
  }
  if (input.subjectType === "computer") {
    if (!input.groups.includes("computer")) return false;
    const [row] = await executor.select({ id: computers.id }).from(computers)
      .where(and(
        eq(computers.id, input.subjectId),
        eq(computers.serverId, input.serverId),
        isNull(computers.revokedAt),
      )).limit(1);
    return !!row;
  }
  return false;
}

/**
 * Emit a group-gated event to every eligible installation on the Server. An
 * installation's own event never goes through here: its type is not in
 * APP_OUTBOUND_EVENT_GROUPS, and its subject is not one of these
 * (emitAppInstallationNotificationEvent is its only emitter).
 */
export async function emitAppFacingNotificationEvent(input: {
  id?: string;
  serverId: string;
  eventType: AppOutboundEventType;
  subjectType: Exclude<AppNotificationSubjectType, "member" | "installation">;
  subjectId: string;
  occurredAt?: Date;
  provenance?: Record<string, unknown>;
}, executor: DatabaseExecutor = getDb()): Promise<{ eventId: string; recipientCount: number }> {
  if (!Object.prototype.hasOwnProperty.call(APP_OUTBOUND_EVENT_GROUPS, input.eventType)) {
    throw new AppNotificationDeliveryError("Unknown app-facing event type");
  }
  if (appNotificationEventSpec(input.eventType)?.subject !== input.subjectType) {
    throw new AppNotificationDeliveryError("Event subject does not match its event type");
  }
  const requiredGroups = appOutboundEventRequiredGroups(input.eventType);
  const provenance = sanitizeProvenance(input.provenance);
  if (!await eventSubjectIsVisible({
    serverId: input.serverId,
    eventType: input.eventType,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    groups: requiredGroups,
    provenance,
  }, executor)) {
    return { eventId: input.id ?? "", recipientCount: 0 };
  }

  const [created] = await executor.insert(notificationEvents).values({
    ...(input.id ? { id: input.id } : {}),
    serverId: input.serverId,
    eventType: input.eventType,
    requiredGroups,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    provenance,
    enqueueTraceparent: enqueueTraceparent(),
    occurredAt: input.occurredAt ?? currentDate(),
  }).onConflictDoNothing().returning({ id: notificationEvents.id });
  const eventId = created?.id ?? input.id;
  if (!eventId) throw new AppNotificationDeliveryError("Event id collision without caller-supplied id");
  if (!created) return { eventId, recipientCount: 0 };

  let recipientCount = 0;
  for (const candidate of await eligibleRecipientInstallations(input.serverId, input.eventType, executor)) {
    const [recipient] = await executor.insert(notificationRecipients).values({
      eventId,
      serverId: input.serverId,
      recipientType: "app_installation",
      recipientId: candidate.installation.id,
    }).onConflictDoNothing().returning({ id: notificationRecipients.id });
    if (!recipient) continue;
    await executor.insert(notificationDeliveries).values({
      notificationId: recipient.id,
      adapter: "webhook",
      configRevision: candidate.configRevision,
      grantRevision: candidate.installation.grantRevision,
      subscriptionRevision: candidate.installation.subscriptionRevision,
    }).onConflictDoNothing();
    recipientCount += 1;
  }
  // After commit: started inside the caller's transaction the drain claimed
  // uncommitted deliveries through it and could post webhooks before commit.
  if (recipientCount > 0) afterAmbientTransaction(() => scheduledDrain?.());
  return { eventId, recipientCount };
}

/**
 * Why an Agent left its Server's Agent directory (`agent.removed`
 * `provenance.reason`): `deleted`, the Agent was deleted (archived), or the
 * App Bot went with its App's installation; `unlisted`, an App Bot still
 * exists but the directory no longer lists it (a Server admin removed or
 * declined it, or its App turned its bot off).
 */
export type AgentRemovedReason = "deleted" | "unlisted";

/**
 * The Agents of `listedBefore` a change just took out of their Server's Agent
 * directory: one `agent.removed` each, in the caller's transaction (the
 * outbox), so a committed change always has its event. `listedBefore` is
 * appAgentDirectoryIdsAmong read in that transaction before the change, so
 * one that never was in it (a personal assistant, an already removed App
 * Bot) gets none; one still in it gets none either. `eventId`: a caller replaying the
 * same change names its event, so the replay writes no second one.
 */
export async function emitAgentsRemovedFromDirectory(input: {
  listedBefore: readonly string[];
  reason: AgentRemovedReason;
  occurredAt: Date;
  eventId?: (agentId: string) => string;
}, executor: DatabaseExecutor): Promise<void> {
  if (input.listedBefore.length === 0) return;
  const rows = await executor.select({ id: agents.id, serverId: agents.serverId }).from(agents)
    .where(inArray(agents.id, [...input.listedBefore]));
  // One still in the directory is not visible to the event (agentRemovedIsVisible): none is written.
  for (const agent of rows) {
    await emitAppFacingNotificationEvent({
      ...(input.eventId ? { id: input.eventId(agent.id) } : {}),
      serverId: agent.serverId,
      eventType: "agent.removed",
      subjectType: "agent",
      subjectId: agent.id,
      occurredAt: input.occurredAt,
      provenance: { reason: input.reason },
    }, executor);
  }
}

/**
 * Emit an event about one App installation, to that installation only (the
 * App that owns it), in the caller's transaction. There is no recipient
 * parameter: the subject and the only possible recipient are the same row, so
 * an installation event can never reach another App. It needs no
 * installer-approved group; the installation receives it while it is active,
 * subscribed to the event and has an enabled webhook. The event row is written
 * either way, so a committed change always has its event and a rolled-back
 * one never does.
 */
export async function emitAppInstallationNotificationEvent(input: {
  eventType: AppInstallationEventType;
  installation: { id: string; serverId: string };
  occurredAt?: Date;
  provenance?: Record<string, unknown>;
}, executor: DatabaseExecutor = getDb()): Promise<{ eventId: string; recipientCount: number }> {
  if (appNotificationEventSpec(input.eventType)?.subject !== "installation") {
    throw new AppNotificationDeliveryError("Not an installation event type");
  }
  const [created] = await executor.insert(notificationEvents).values({
    serverId: input.installation.serverId,
    eventType: input.eventType,
    requiredGroups: [],
    subjectType: "installation",
    subjectId: input.installation.id,
    provenance: sanitizeProvenance(input.provenance),
    enqueueTraceparent: enqueueTraceparent(),
    occurredAt: input.occurredAt ?? currentDate(),
  }).returning({ id: notificationEvents.id });
  if (!created) throw new AppNotificationDeliveryError("Event insert returned no row");

  const [candidate] = await executor.select({
    installation: oauthClientInstalls,
    configRevision: oauthAppWebhookConfigs.revision,
  }).from(oauthClientInstalls)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthClientInstalls.clientId))
    .innerJoin(oauthAppWebhookConfigs, eq(oauthAppWebhookConfigs.clientId, oauthClients.id))
    .where(and(
      eq(oauthClientInstalls.id, input.installation.id),
      eq(oauthClientInstalls.serverId, input.installation.serverId),
      eq(oauthClientInstalls.status, "active"),
      eq(oauthClients.enabled, true),
      oauthClientIsUserManagedPredicate(),
      eq(oauthAppWebhookConfigs.enabled, true),
    ))
    .limit(1);
  if (!candidate || !candidate.installation.subscribedEvents.includes(input.eventType)) {
    return { eventId: created.id, recipientCount: 0 };
  }
  const [recipient] = await executor.insert(notificationRecipients).values({
    eventId: created.id,
    serverId: input.installation.serverId,
    recipientType: "app_installation",
    recipientId: candidate.installation.id,
  }).returning({ id: notificationRecipients.id });
  await executor.insert(notificationDeliveries).values({
    notificationId: recipient!.id,
    adapter: "webhook",
    configRevision: candidate.configRevision,
    grantRevision: candidate.installation.grantRevision,
    subscriptionRevision: candidate.installation.subscriptionRevision,
  });
  afterAmbientTransaction(() => scheduledDrain?.());
  return { eventId: created.id, recipientCount: 1 };
}

/**
 * `installation.removed`: one of the App's installations is gone, in the
 * caller's transaction (appInstallationRemovals.ts recordAppInstallationRemoval,
 * the only caller; an offline marketplace approval writes the same rows in
 * SQL, migration 0822). Addressed to the App itself (recipient `app`), not to
 * a subscription: the installation and its subscription are gone with it.
 * Every App with an enabled webhook gets it, no group, declaration or
 * subscription needed: it is a fact about the App's own installation. The
 * event row is written either way. No actor: an App never learns who removed
 * it.
 */
export async function emitAppInstallationRemovedEvent(input: {
  clientId: string;
  installationId: string;
  serverId: string;
  removedAt: Date;
  reason: AppInstallationRemovalReason;
}, executor: DatabaseExecutor): Promise<{ eventId: string; recipientCount: number }> {
  const [created] = await executor.insert(notificationEvents).values({
    serverId: input.serverId,
    eventType: APP_INSTALLATION_REMOVED_EVENT,
    requiredGroups: [],
    subjectType: "installation",
    subjectId: input.installationId,
    provenance: { reason: input.reason },
    enqueueTraceparent: enqueueTraceparent(),
    occurredAt: input.removedAt,
  }).returning({ id: notificationEvents.id });
  if (!created) throw new AppNotificationDeliveryError("Event insert returned no row");
  const [webhook] = await executor.select({ revision: oauthAppWebhookConfigs.revision })
    .from(oauthAppWebhookConfigs)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthAppWebhookConfigs.clientId))
    .where(and(
      eq(oauthAppWebhookConfigs.clientId, input.clientId),
      eq(oauthAppWebhookConfigs.enabled, true),
      eq(oauthClients.enabled, true),
      oauthClientIsUserManagedPredicate(),
    ))
    .limit(1);
  if (!webhook) return { eventId: created.id, recipientCount: 0 };
  const [recipient] = await executor.insert(notificationRecipients).values({
    eventId: created.id,
    serverId: input.serverId,
    recipientType: "app",
    recipientId: input.clientId,
  }).returning({ id: notificationRecipients.id });
  await executor.insert(notificationDeliveries).values({
    notificationId: recipient!.id,
    adapter: "webhook",
    configRevision: webhook.revision,
    // Not an installation's: no grant or subscription to be stale against.
    grantRevision: 0,
    subscriptionRevision: 0,
  });
  afterAmbientTransaction(() => scheduledDrain?.());
  return { eventId: created.id, recipientCount: 1 };
}

/** Every installation on the Server that could receive an event now, with its effective authority. */
async function recipientCandidates(serverId: string, executor: DatabaseExecutor) {
  const rows = await executor.select({
    installation: oauthClientInstalls,
    currentGroups: oauthClients.outboundCurrentGroups,
    currentEvents: oauthClients.outboundCurrentEvents,
    loginMode: oauthClients.loginMode,
    appType: oauthClients.appType,
    clientServerId: oauthClients.serverId,
    accountLoginSuspendedAt: oauthClients.accountLoginSuspendedAt,
    configRevision: oauthAppWebhookConfigs.revision,
  }).from(oauthClientInstalls)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthClientInstalls.clientId))
    .innerJoin(oauthAppWebhookConfigs, eq(oauthAppWebhookConfigs.clientId, oauthClients.id))
    .where(and(
      eq(oauthClientInstalls.serverId, serverId),
      eq(oauthClientInstalls.status, "active"),
      eq(oauthClients.enabled, true),
      oauthClientIsUserManagedPredicate(),
      eq(oauthAppWebhookConfigs.enabled, true),
    ));
  return rows.map((row) => ({
    ...row,
    effective: computeEffectiveAppOutboundAuthority({
      currentGroups: row.currentGroups,
      currentEvents: row.currentEvents,
      approvedGroups: row.installation.approvedGroups,
      subscribedEvents: row.installation.subscribedEvents,
      serverInfoWithoutServer: serverInfoWithoutServerFor(row),
    }),
  }));
}

type RecipientCandidate = Awaited<ReturnType<typeof recipientCandidates>>[number];

/** The installation gets this event whoever it is about (not only as a person's own). */
async function takesEventForEveryone(
  candidate: RecipientCandidate,
  eventType: AppOutboundEventType,
  executor: DatabaseExecutor,
): Promise<boolean> {
  if (!candidate.effective.events.includes(eventType)) return false;
  return includesAll(candidate.effective.groups, appOutboundEventRequiredGroups(eventType))
    // A basic-info event without `server`: someone eligible signed in now
    // (checked again at send time).
    || (ACCOUNT_MODE_SERVER_INFO_EVENTS.includes(eventType)
      && await accountModeServerInfoEligible({ clientId: candidate.installation.clientId, serverId: candidate.installation.serverId }, executor));
}

async function eligibleRecipientInstallations(
  serverId: string,
  eventType: AppOutboundEventType,
  executor: DatabaseExecutor,
) {
  const eligible: RecipientCandidate[] = [];
  for (const candidate of await recipientCandidates(serverId, executor)) {
    if (await takesEventForEveryone(candidate, eventType, executor)) eligible.push(candidate);
  }
  return eligible;
}

/** An installation row with its App, as appOwnMemberEvents reads it. */
function ownMemberEventInstallation(row: {
  installation: { clientId: string };
  accountLoginSuspendedAt: Date | null;
  effective: OwnMemberEventInstallation["effective"];
}): OwnMemberEventInstallation {
  return { clientId: row.installation.clientId, accountLoginSuspendedAt: row.accountLoginSuspendedAt, effective: row.effective };
}

/** accountModeServerInfoInScope for an installation row joined with its App. */
function serverInfoWithoutServerFor(row: {
  installation: { serverId: string };
  loginMode: string;
  appType: string;
  clientServerId: string;
}): boolean {
  return accountModeServerInfoInScope({ loginMode: row.loginMode, appType: row.appType, serverId: row.clientServerId }, row.installation.serverId);
}

export type AppFacingMemberEventType = "server.member_added" | "server.member_removed" | "server.member_role_changed";
export type AppFacingMember = { principalType: "human" | "agent"; principalId: string; role: string };

const MEMBER_EVENT_INSERT_CHUNK = 500;

type AppFacingMemberEventsInput = {
  serverId: string;
  eventType: AppFacingMemberEventType;
  members: readonly AppFacingMember[];
  occurredAt?: Date;
  provenance: Record<string, unknown>;
};

/**
 * Emit one membership event per member, in the caller's transaction (the
 * outbox). Installations are resolved once, so announcing every member of a
 * deleted Server stays a few bulk inserts. When no installation subscribes,
 * nothing is written. Call kickAppNotificationDelivery() after commit.
 *
 * A `server.member_removed` of people (every way a person leaves a Server:
 * removed, left, the Server deleted, the account deleted) also ends what
 * Apps know of them there through a card execute (#proj-apps:#130,
 * appCardExecutors.ts), after the event rows, whether or not any App
 * subscribes: the removal still names them, nothing later does.
 */
export async function emitAppFacingMemberEvents(input: AppFacingMemberEventsInput, executor: DatabaseExecutor = getDb()): Promise<{ eventCount: number; recipientCount: number }> {
  const written = await writeAppFacingMemberEvents(input, executor);
  if (input.eventType === "server.member_removed") {
    await endAppCardExecutorsOnLeave(executor, {
      serverId: input.serverId,
      userIds: input.members.filter((member) => member.principalType === "human").map((member) => member.principalId),
    });
  }
  return written;
}

async function writeAppFacingMemberEvents(input: AppFacingMemberEventsInput, executor: DatabaseExecutor): Promise<{ eventCount: number; recipientCount: number }> {
  const assistants = await personalAssistantIdsAmong(
    input.members.filter((member) => member.principalType === "agent").map((member) => member.principalId),
    executor,
  );
  const members = input.members.filter((member) => !(member.principalType === "agent" && assistants.has(member.principalId)));
  if (members.length === 0) return { eventCount: 0, recipientCount: 0 };
  const requiredGroups = appOutboundEventRequiredGroups(input.eventType);
  const subjectType = appNotificationEventSpec(input.eventType)?.subject;
  if (subjectType !== "member") throw new AppNotificationDeliveryError("Not a member event type");
  const baseProvenance = sanitizeProvenance(input.provenance);
  if (!await eventSubjectIsVisible({
    serverId: input.serverId,
    eventType: input.eventType,
    subjectType,
    subjectId: input.serverId,
    groups: requiredGroups,
    provenance: baseProvenance,
  }, executor)) return { eventCount: 0, recipientCount: 0 };
  const candidates = await recipientCandidates(input.serverId, executor);
  const everyone: RecipientCandidate[] = [];
  for (const candidate of candidates) {
    if (await takesEventForEveryone(candidate, input.eventType, executor)) everyone.push(candidate);
  }
  // Installations without `server` that take a person's own membership events
  // (appOwnMemberEvents): a row only for a member signed in to that App.
  const ownOnly = candidates
    .map((candidate) => ({ candidate, own: ownMemberEventInstallation(candidate) }))
    .filter(({ own }) => APP_OWN_MEMBER_EVENTS.some((type) => takesOwnMemberEvent(own, type)));
  if (everyone.length === 0 && ownOnly.length === 0) return { eventCount: 0, recipientCount: 0 };

  const occurredAt = input.occurredAt ?? currentDate();
  const traceparent = enqueueTraceparent();
  let eventCount = 0;
  let recipientCount = 0;
  for (let offset = 0; offset < members.length; offset += MEMBER_EVENT_INSERT_CHUNK) {
    const chunk = members.slice(offset, offset + MEMBER_EVENT_INSERT_CHUNK).map((member) => {
      const provenance = sanitizeProvenance({
        ...baseProvenance,
        principal_type: member.principalType,
        role: member.role,
      });
      // The type such an installation would see decides which take it.
      const view = ownMemberEventView(input.eventType, provenance);
      return {
        member,
        provenance,
        removal: isMemberRemoval(input.eventType, provenance),
        ownOnly: view ? ownOnly.filter(({ own }) => takesOwnMemberEvent(own, view.type)) : [],
      };
    });
    const takers = chunk.filter((entry) => entry.ownOnly.length > 0);
    const signedIn = await signedInForOwnMemberEvents({
      userIds: takers.map((entry) => entry.member.principalId),
      removalUserIds: new Set(takers.filter((entry) => entry.removal).map((entry) => entry.member.principalId)),
      clients: new Map(ownOnly.map(({ own }) => [own.clientId, own])),
    }, executor);
    const events = chunk.flatMap((entry) => {
      const recipients = [
        ...everyone,
        ...entry.ownOnly
          .filter(({ own }) => signedIn.has(`${own.clientId}:${entry.member.principalId}`))
          .map(({ candidate }) => candidate),
      ];
      if (recipients.length === 0) return [];
      return [{
        row: {
          id: randomUUID(),
          serverId: input.serverId,
          eventType: input.eventType,
          requiredGroups,
          subjectType,
          subjectId: entry.member.principalId,
          provenance: entry.provenance,
          enqueueTraceparent: traceparent,
          occurredAt,
        },
        recipients,
      }];
    });
    if (events.length === 0) continue;
    eventCount += events.length;
    await executor.insert(notificationEvents).values(events.map(({ row }) => row));
    const recipientRows = events.flatMap((event) => event.recipients.map((candidate) => ({
      id: randomUUID(),
      eventId: event.row.id,
      serverId: input.serverId,
      recipientType: "app_installation" as const,
      recipientId: candidate.installation.id,
      candidate,
    })));
    await executor.insert(notificationRecipients).values(recipientRows.map(({ candidate: _candidate, ...row }) => row));
    await executor.insert(notificationDeliveries).values(recipientRows.map(({ id, candidate }) => ({
      notificationId: id,
      adapter: "webhook" as const,
      configRevision: candidate.configRevision,
      grantRevision: candidate.installation.grantRevision,
      subscriptionRevision: candidate.installation.subscriptionRevision,
    })));
    recipientCount += recipientRows.length;
  }
  return { eventCount, recipientCount };
}

/**
 * Start a drain now. Emits run inside the caller's transaction, so a drain
 * started from there can run before commit and find nothing; callers that
 * need prompt delivery call this after commit. The poll is the fallback.
 */
export function kickAppNotificationDelivery(): void {
  scheduledDrain?.();
}

/**
 * Render an event subject for one installation. A member is identified by the
 * installation-scoped member_ref. `sub` is added only when the App already
 * received exactly this `sub` at a sign-in (RFC 051 amendment, 2026-10-05), so
 * it tells the App nothing it does not already know. The principal signed in
 * to this App through this Server when:
 * - they signed in to this same App on this same Server (server mode, and
 *   every Agent), whatever their role; or
 * - RFC 079 D18 (allowed by D8): the person signed in to the App in account
 *   mode, a login that names no Server. Then `sub` goes with their events on
 *   every Server in the App's audience: a delivery goes only to an active
 *   installation on the event's Server, and for a server-local App only its
 *   own Server counts. Not with an event that shows them only as a guest
 *   there (joining or leaving as one): a guest cannot use an account-mode App
 *   on that Server (D7), as /servers does not list it. A role change into or
 *   out of guest carries it, so the App learns whose access to suspend.
 * A removal (isMemberRemoval) of someone who signed in through this Server
 * always names them (RFC 079 D24). Any other event names them through an
 * account-mode login only while the account-login switches (global
 * oauth_account_login and the App's account_login_suspended_at) allow it; a
 * Server-bound login never depends on them. The switches limit what an App
 * learns, never what it is told to give up.
 */
async function renderEventSubject(
  event: typeof notificationEvents.$inferSelect,
  installation: typeof oauthClientInstalls.$inferSelect,
  executor: DatabaseExecutor,
): Promise<Record<string, unknown>> {
  if (event.subjectType !== "member" || !event.subjectId) {
    return { type: event.subjectType, id: event.subjectId };
  }
  const principalType = event.provenance.principal_type === "agent" ? "agent" : "human";
  const removal = isMemberRemoval(event.eventType, event.provenance);
  const previousRole = event.provenance.previous_role;
  const usableHere = event.provenance.role !== "guest" || (typeof previousRole === "string" && previousRole !== "guest");
  // Any token ever issued counts, expired or revoked included, on purpose: a
  // removal revokes the member's tokens in the same commit, and the App still
  // needs `sub` to know whose access to suspend. Do not add `revokedAt IS
  // NULL`. If expired tokens are ever pruned, keep a separate record of which
  // principal signed in to which App first, or early sign-ins lose `sub`.
  // The same record decides a removal, the one event the switches never hold
  // back: no record for this App, no `sub`, as before.
  const [signedIn] = await executor.select({
    serverId: oauthAccessTokens.serverId,
    accountLoginSuspendedAt: oauthClients.accountLoginSuspendedAt,
  }).from(oauthAccessTokens)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthAccessTokens.clientId))
    .where(and(
      eq(oauthAccessTokens.clientId, installation.clientId),
      eq(oauthAccessTokens.principalType, principalType),
      principalType === "agent"
        ? eq(oauthAccessTokens.agentId, event.subjectId)
        : eq(oauthAccessTokens.userId, event.subjectId),
      or(
        eq(oauthAccessTokens.serverId, installation.serverId),
        principalType === "human" && usableHere
          ? and(
            isNull(oauthAccessTokens.serverId),
            eq(oauthClients.loginMode, "account"),
            or(eq(oauthClients.appType, "third_party_global"), eq(oauthClients.serverId, installation.serverId)),
          )
          : undefined,
      ),
    ))
    // A login on this Server first: it needs no kill switch read.
    .orderBy(sql`${oauthAccessTokens.serverId} ASC NULLS LAST`)
    .limit(1);
  // A removal always names them. Otherwise an account-mode login counts only
  // while the global + per-App account-login gate allows it, read at send
  // time (a retry reads it again).
  const viaSignIn = !!signedIn && (
    removal
    || signedIn.serverId !== null
    || (await evaluateAccountLoginGate({
      userId: event.subjectId,
      clientRecordId: installation.clientId,
      accountLoginSuspendedAt: signedIn.accountLoginSuspendedAt,
      surface: "membership_event",
    }, executor)).allowed
  );
  // #proj-apps:#130: a person this App knows through a successful card
  // execute on this installation counts as a Server-bound sign-in does
  // (whatever their role, no switch): a removal whenever the record existed,
  // any other event created before it ended (appCardExecutors.ts).
  const withSub = viaSignIn || (principalType === "human" && await appCardExecutorKnownForEvent(executor, {
    installationId: installation.id,
    userId: event.subjectId,
    eventCreatedAt: event.createdAt,
    removal,
  }));
  return {
    type: "member",
    principal_type: principalType,
    ...deriveAppMemberRef({
      clientId: installation.clientId,
      installationId: installation.id,
      principalId: event.subjectId,
    }),
    ...(withSub ? { sub: event.subjectId } : {}),
  };
}

/**
 * An event's `data`, rendered for the installation at send time. Only
 * `installation.bot_changed` has any: the bot's state when the delivery is
 * sent (the lookup's mapping), so a retry or a late delivery never reports a
 * state the installation has since left.
 */
async function renderEventData(
  event: typeof notificationEvents.$inferSelect,
  installation: typeof oauthClientInstalls.$inferSelect,
  executor: DatabaseExecutor,
): Promise<Record<string, unknown> | null> {
  if (event.eventType !== "installation.bot_changed") return null;
  // Dynamic: appBotIdentityService emits through this module.
  const { readInstallationBotChangedData } = await import("./appBotIdentityService");
  return readInstallationBotChangedData(executor, installation.id);
}

/**
 * POST to a public HTTPS endpoint: DNS-pinned to a public address, no
 * redirects, TLS verified. Shared by app webhooks and the agent inbox push.
 * Every refusal or failure is recorded once (`webhook`, appOutboundRefusals.ts);
 * an answer, 3xx included, is still returned to the caller as before.
 */
export async function postPublicHttps(input: Parameters<WebhookPost>[0]): Promise<WebhookPostResponse> {
  const refused = (reason: AppOutboundFetchRefusalReason) =>
    recordAppOutboundFetchRefusal({ path: "webhook", reason, context: input.context, url: input.endpointUrl });
  let url: URL;
  try {
    url = new URL(input.endpointUrl);
  } catch (error) {
    refused("other");
    throw error;
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const startedAt = performance.now();
  const sinceStart = () => Math.round(performance.now() - startedAt);
  let addresses: LookupAddress[];
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch (error) {
    refused("dns_failed");
    throw error;
  }
  const timing: WebhookPostTiming = { dnsMs: sinceStart(), socketReused: false };
  if (addresses.length === 0 || addresses.some((entry) => !isPublicWebhookAddress(entry.address))) {
    refused(addresses.length === 0 ? "dns_failed" : "private_address");
    throw new AppNotificationDeliveryError("Webhook host resolved to a private or special-use address");
  }
  const pinned = pickPinnedWebhookAddress(addresses);
  return new Promise((resolve, reject) => {
    // Set once the App answered: a later error (a reset while the body drains) is not a refusal.
    let answered = false;
    const request = httpsRequest({
      protocol: "https:",
      hostname,
      // Any port, unlike link previews (443 only, appLinkPreviewHttp.ts): a webhook
      // or inbox push endpoint is a whole URL its owner configures, port included
      // (normalizeAppWebhookEndpoint accepts one), and no origin is matched
      // against it. The address rule above, not the port, decides where Raft may connect.
      port: url.port ? Number(url.port) : 443,
      path: `${url.pathname}${url.search}`,
      method: "POST",
      headers: input.headers,
      servername: hostname,
      rejectUnauthorized: true,
      lookup: createAppWebhookPinnedLookup(pinned) as never,
    }, (response) => {
      timing.ttfbMs = sinceStart();
      answered = true;
      response.resume();
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) refused("redirect");
      const retryAfter = response.headers["retry-after"];
      const requestId = responseRequestId((name) => {
        const value = response.headers[name];
        return typeof value === "string" ? value : undefined;
      });
      resolve({
        status,
        ...(typeof retryAfter === "string" ? { retryAfter } : {}),
        ...(requestId ? { requestId } : {}),
        timing,
      });
    });
    let timedOut = false;
    let nonPublicSocket = false;
    // First listener on the request, before anything else can make it emit.
    request.on("error", (error) => {
      // Connected means TLS finished, or a kept-alive socket was reused.
      const connected = timing.tlsMs !== undefined || timing.socketReused;
      if (!answered) refused(nonPublicSocket ? "private_address" : timedOut ? "other" : transportRefusalReason(error));
      reject(new WebhookPostError(error, { ...timing }, timedOut ? (connected ? "response" : "connect") : null));
    });
    const timeout = setClockTimeout(() => {
      timedOut = true;
      request.destroy(new Error("Webhook request timed out"));
    }, input.timeoutMs);
    request.once("close", () => clearClockTimeout(timeout));
    request.on("socket", (socket) => {
      // A reused keep-alive socket is already connected: no connect/TLS phase.
      timing.socketReused = !socket.connecting;
      socket.once("connect", () => { timing.connectMs = sinceStart(); });
      socket.once("secureConnect", () => { timing.tlsMs = sinceStart(); });
      socket.once("connect", () => {
        if (!socket.remoteAddress || !isPublicWebhookAddress(socket.remoteAddress)) {
          nonPublicSocket = true;
          request.destroy(new Error("Webhook connection reached a non-public address"));
        }
      });
    });
    request.end(input.body);
  });
}

export function appWebhookDeliveryOutcomeForStatus(status: number, attemptNumber: number): "delivered" | "retry" | "dead_lettered" {
  if (status >= 200 && status < 300) return "delivered";
  const retryable = status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
  if (retryable && attemptNumber < MAX_DELIVERY_ATTEMPTS) return "retry";
  return "dead_lettered";
}

async function finishDeliveryAttempt(input: {
  deliveryId: string;
  attemptNumber: number;
  configRevision: number;
  outcome: "delivered" | "retry" | "suppressed" | "dead_lettered";
  httpStatus?: number | null;
  errorCode?: string | null;
  now: Date;
}, executor: DatabaseExecutor) {
  await executor.insert(notificationDeliveryAttempts).values({
    deliveryId: input.deliveryId,
    attemptNumber: input.attemptNumber,
    configRevision: input.configRevision,
    httpStatus: input.httpStatus ?? null,
    outcome: input.outcome,
    errorCode: input.errorCode?.slice(0, 100) ?? null,
  }).onConflictDoNothing();
  const terminal = input.outcome !== "retry";
  const nextAttemptAt = input.outcome === "retry"
    ? new Date(input.now.getTime() + RETRY_DELAYS_MS[Math.min(input.attemptNumber - 1, RETRY_DELAYS_MS.length - 1)])
    : input.now;
  await executor.update(notificationDeliveries).set({
    status: input.outcome === "retry" ? "pending" : input.outcome,
    configRevision: input.configRevision,
    nextAttemptAt,
    lockedAt: null,
    lastAttemptAt: input.now,
    deliveredAt: input.outcome === "delivered" ? input.now : null,
    terminalReason: terminal && input.outcome !== "delivered" ? (input.errorCode ?? input.outcome) : null,
    lastError: input.outcome === "retry" || input.outcome === "dead_lettered" ? input.errorCode ?? null : null,
    updatedAt: input.now,
  }).where(and(
    eq(notificationDeliveries.id, input.deliveryId),
    eq(notificationDeliveries.attemptCount, input.attemptNumber),
  ));
}

type DeliveryAttemptResult = {
  outcome: "delivered" | "retry" | "dead_lettered";
  status: number;
  errorCode: string | null;
  timing: WebhookPostTiming | undefined;
  timeoutPhase: WebhookPostError["timeoutPhase"];
};

function deliveryAttemptTraceAttrs(result: DeliveryAttemptResult): TraceAttributes {
  const { timing } = result;
  return {
    outcome: result.outcome,
    http_status: result.status || null,
    error_code: result.errorCode,
    "webhook.timeout_phase": result.timeoutPhase,
    ...(timing ? {
      "webhook.dns_ms": timing.dnsMs,
      "webhook.connect_ms": timing.connectMs ?? null,
      "webhook.tls_ms": timing.tlsMs ?? null,
      "webhook.ttfb_ms": timing.ttfbMs ?? null,
      "webhook.socket_reused": timing.socketReused,
    } : {}),
  };
}

/** What a delivery's body says beside its delivery id and attempt. */
type DeliveryPayload = { installation_id: string; event: Record<string, unknown> };

/**
 * One attempt of a claimed delivery: the body signed with the App's webhook
 * secret and POSTed, its own child span, and the attempt recorded.
 */
async function sendDeliveryAttempt(input: {
  executor: DatabaseExecutor;
  post: WebhookPost | undefined;
  now: Date;
  claimed: typeof notificationDeliveries.$inferSelect;
  config: typeof oauthAppWebhookConfigs.$inferSelect;
  /** The Server the event is from, for the refusal log line. */
  serverId: string | null;
  eventType: string;
  enqueueTraceparent: string | null;
  payload: () => Promise<DeliveryPayload>;
}): Promise<DeliveryAttemptResult["outcome"]> {
  const { executor, now, claimed, config } = input;
  const attemptNumber = claimed.attemptCount;
  const timestamp = Math.floor(now.getTime() / 1000).toString();
  const enqueueContext = parseTraceparent(input.enqueueTraceparent);
  // Each attempt that is sent is a child span of the drain, and the POST
  // carries its traceparent so the App can put its own work on this trace.
  // The change that wrote the event is on another trace (the drain is its
  // own root): the span names it with enqueue_trace_id / enqueue_span_id,
  // as Raft's tracer has no span links.
  const attempt = await withTraceChildSpan(
    "server.app_notification_delivery.attempt",
    {
      surface: "server",
      kind: "client",
      attrs: {
        delivery_id: claimed.id,
        event_type: input.eventType,
        attempt: attemptNumber,
        ...(enqueueContext ? { enqueue_trace_id: enqueueContext.traceId, enqueue_span_id: enqueueContext.spanId } : {}),
      },
    },
    async (): Promise<DeliveryAttemptResult> => {
      let status = 0;
      let errorCode: string | null = null;
      let timing: WebhookPostTiming | undefined;
      let timeoutPhase: WebhookPostError["timeoutPhase"] = null;
      try {
        const { installation_id, event } = await input.payload();
        const body = JSON.stringify({ installation_id, delivery_id: claimed.id, attempt: attemptNumber, event });
        const secret = decryptAppWebhookSigningSecret(config, claimed.configRevision, now);
        // Signed: the timestamp and the body only. traceparent is not signed.
        const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
        // The same delivery, timestamp, body and key as Standard Webhooks
        // (#proj-apps:#153): the delivery id is the row's, the same on every retry.
        const standard = standardWebhookHeaders(body, claimed.id, Number(timestamp), standardWebhookSecret(secret));
        const attemptContext = getCurrentTraceContext();
        const response = await (input.post ?? postPublicHttps)({
          endpointUrl: config.endpointUrl,
          body,
          timeoutMs: DELIVERY_TIMEOUT_MS,
          context: { appId: config.clientId, serverId: input.serverId },
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body).toString(),
            "user-agent": "Raft-App-Webhook/1.0",
            "x-raft-delivery": claimed.id,
            "x-raft-timestamp": timestamp,
            "x-raft-signature": `v1=${signature}`,
            ...standard,
            // Sampled (01): Raft records every span, so an App need not drop ours (Tenny, #proj-stamp:#160).
            ...(attemptContext ? { traceparent: formatTraceparent({ ...attemptContext, traceFlags: "01" }) } : {}),
          },
        });
        status = response.status;
        timing = response.timing;
        if (!(status >= 200 && status < 300)) errorCode = `http_${status || "invalid"}`;
      } catch (error) {
        errorCode = appWebhookDeliveryErrorCode(error);
        if (error instanceof WebhookPostError) {
          timing = error.timing;
          timeoutPhase = error.timeoutPhase;
        }
      }
      return { outcome: appWebhookDeliveryOutcomeForStatus(status, attemptNumber), status, errorCode, timing, timeoutPhase };
    },
    {
      onSuccess: deliveryAttemptTraceAttrs,
      statusOf: (result) => result.outcome === "delivered" ? "ok" : "error",
    },
  );
  const { outcome, status, errorCode } = attempt;
  // One event per attempt on the drain span too (as before the attempt
  // span): the outcome and, when the POST started, where its time went
  // (connect/TLS kept on a timeout).
  addTraceEvent("app_webhook.delivery.attempted", { attempt: attemptNumber, ...deliveryAttemptTraceAttrs(attempt) });
  await finishDeliveryAttempt({
    deliveryId: claimed.id,
    attemptNumber,
    configRevision: config.revision,
    outcome,
    httpStatus: status || null,
    errorCode,
    now,
  }, executor);
  return outcome;
}

type DrainSummary = { claimed: number; delivered: number; retried: number; suppressed: number; deadLettered: number };

function countOutcome(summary: DrainSummary, outcome: DeliveryAttemptResult["outcome"] | "suppressed"): void {
  if (outcome === "delivered") summary.delivered += 1;
  else if (outcome === "retry") summary.retried += 1;
  else if (outcome === "suppressed") summary.suppressed += 1;
  else summary.deadLettered += 1;
}

/**
 * A delivery addressed to the App itself (`installation.removed`): sent while
 * the App exists, is enabled and its webhook is on, whatever became of the
 * Server or of later installations (the old installation stays gone). Signed
 * with the App's webhook secret like every delivery; no installation token
 * is involved. The body has the envelope of every delivery, `installation_id`
 * the installation that is gone.
 */
async function deliverToApp(input: {
  executor: DatabaseExecutor;
  post: WebhookPost | undefined;
  now: Date;
  claimed: typeof notificationDeliveries.$inferSelect;
  base: { notification: typeof notificationRecipients.$inferSelect; event: typeof notificationEvents.$inferSelect };
}): Promise<DeliveryAttemptResult["outcome"] | "suppressed"> {
  const { executor, now, claimed, base: { notification, event } } = input;
  const [app] = await executor.select({ clientEnabled: oauthClients.enabled, config: oauthAppWebhookConfigs })
    .from(oauthClients)
    .innerJoin(oauthAppWebhookConfigs, eq(oauthAppWebhookConfigs.clientId, oauthClients.id))
    .where(and(eq(oauthClients.id, notification.recipientId), oauthClientIsUserManagedPredicate()))
    .limit(1);
  const installationId = event.subjectId;
  const reason = event.provenance.reason;
  if (!app || !app.clientEnabled || !app.config.enabled || event.eventType !== APP_INSTALLATION_REMOVED_EVENT
    || event.subjectType !== "installation" || !installationId || typeof reason !== "string") {
    await finishDeliveryAttempt({
      deliveryId: claimed.id,
      attemptNumber: claimed.attemptCount,
      configRevision: app?.config.revision ?? claimed.configRevision,
      outcome: "suppressed",
      errorCode: "authority_inactive",
      now,
    }, executor);
    return "suppressed";
  }
  const removedAt = event.occurredAt.toISOString();
  return sendDeliveryAttempt({
    executor,
    post: input.post,
    now,
    claimed,
    config: app.config,
    serverId: event.serverId,
    eventType: event.eventType,
    enqueueTraceparent: event.enqueueTraceparent,
    payload: async () => ({
      installation_id: installationId,
      event: {
        id: event.id,
        type: event.eventType,
        server_id: event.serverId,
        occurred_at: removedAt,
        subject: { type: "installation", id: installationId },
        provenance: {},
        data: { installation_id: installationId, server_id: event.serverId, removed_at: removedAt, reason },
      },
    }),
  });
}

export async function drainAppNotificationDeliveries(input: {
  batchSize?: number;
  executor?: DatabaseExecutor;
  post?: WebhookPost;
  now?: Date;
} = {}): Promise<DrainSummary> {
  const executor = input.executor ?? getDb();
  const now = input.now ?? currentDate();
  const staleLockedAt = new Date(now.getTime() - DELIVERY_LOCK_TIMEOUT_MS);
  const candidates = await executor.select({ id: notificationDeliveries.id })
    .from(notificationDeliveries)
    .where(and(
      lte(notificationDeliveries.nextAttemptAt, now),
      or(
        eq(notificationDeliveries.status, "pending"),
        and(eq(notificationDeliveries.status, "processing"), lt(notificationDeliveries.lockedAt, staleLockedAt)),
      ),
    ))
    .orderBy(asc(notificationDeliveries.nextAttemptAt))
    .limit(input.batchSize ?? DELIVERY_BATCH_SIZE);
  const summary: DrainSummary = { claimed: 0, delivered: 0, retried: 0, suppressed: 0, deadLettered: 0 };

  for (const candidate of candidates) {
    const [claimed] = await executor.update(notificationDeliveries).set({
      status: "processing",
      lockedAt: now,
      attemptCount: sql`${notificationDeliveries.attemptCount} + 1`,
      updatedAt: now,
    }).where(and(
      eq(notificationDeliveries.id, candidate.id),
      lte(notificationDeliveries.nextAttemptAt, now),
      or(
        eq(notificationDeliveries.status, "pending"),
        and(eq(notificationDeliveries.status, "processing"), lt(notificationDeliveries.lockedAt, staleLockedAt)),
      ),
    )).returning();
    if (!claimed) continue;
    summary.claimed += 1;

    const [base] = await executor.select({
      notification: notificationRecipients,
      event: notificationEvents,
    }).from(notificationRecipients)
      .innerJoin(notificationEvents, eq(notificationEvents.id, notificationRecipients.eventId))
      .where(eq(notificationRecipients.id, claimed.notificationId)).limit(1);
    if (base?.notification.recipientType === "app") {
      countOutcome(summary, await deliverToApp({ executor, post: input.post, now, claimed, base }));
      continue;
    }
    const [authority] = base ? await executor.select({
      installation: oauthClientInstalls,
      clientEnabled: oauthClients.enabled,
      currentGroups: oauthClients.outboundCurrentGroups,
      currentEvents: oauthClients.outboundCurrentEvents,
      loginMode: oauthClients.loginMode,
      appType: oauthClients.appType,
      clientServerId: oauthClients.serverId,
      accountLoginSuspendedAt: oauthClients.accountLoginSuspendedAt,
      config: oauthAppWebhookConfigs,
    }).from(oauthClientInstalls)
      .innerJoin(oauthClients, eq(oauthClients.id, oauthClientInstalls.clientId))
      .innerJoin(oauthAppWebhookConfigs, eq(oauthAppWebhookConfigs.clientId, oauthClients.id))
      .where(and(
        eq(oauthClientInstalls.id, base.notification.recipientId),
        oauthClientIsUserManagedPredicate(),
      )).limit(1) : [];

    const attemptNumber = claimed.attemptCount;
    if (!base || !authority || authority.installation.status !== "active" || !authority.clientEnabled || !authority.config.enabled
      || base.event.serverId !== authority.installation.serverId || base.notification.serverId !== authority.installation.serverId) {
      await finishDeliveryAttempt({
        deliveryId: claimed.id,
        attemptNumber,
        configRevision: authority?.config.revision ?? claimed.configRevision,
        outcome: "suppressed",
        errorCode: "authority_inactive",
        now,
      }, executor);
      summary.suppressed += 1;
      continue;
    }

    const serverInfoWithoutServer = serverInfoWithoutServerFor(authority);
    const effective = computeEffectiveAppOutboundAuthority({
      currentGroups: authority.currentGroups,
      currentEvents: authority.currentEvents,
      approvedGroups: authority.installation.approvedGroups,
      subscribedEvents: authority.installation.subscribedEvents,
      serverInfoWithoutServer,
    });
    // The row's subject must be the one its event type is registered with, so
    // a row can't borrow the installation subject to skip groups. An
    // installation event goes only to the installation it is about. A
    // basic-info event may go without `server` to an App in scope for it;
    // eventSubjectIsVisible then reads accountModeServerInfoEligible. Without
    // `server`, a member event goes only as the person's own
    // (appOwnMemberEvents), shown as such an installation sees it.
    const spec = appNotificationEventSpec(base.event.eventType);
    const asIs = { type: base.event.eventType, provenance: base.event.provenance };
    let shown: { type: string; provenance: Record<string, unknown> } | null = null;
    if (!spec || spec.subject !== base.event.subjectType) {
      // Not the subject its type is registered with: suppressed.
    } else if (spec.subject === "installation") {
      shown = base.event.subjectId === authority.installation.id
        && base.notification.recipientId === authority.installation.id
        && authority.installation.subscribedEvents.includes(base.event.eventType) ? asIs : null;
    } else if (spec.subject === "member" && !effective.groups.includes("server")) {
      shown = base.event.subjectId && await memberEventIsVisible({
        serverId: base.event.serverId,
        subjectId: base.event.subjectId,
        provenance: base.event.provenance,
      }, executor)
        ? await ownMemberEventForDelivery({
          event: base.event,
          installation: ownMemberEventInstallation({ ...authority, effective }),
        }, executor)
        : null;
    } else {
      shown = effective.events.includes(base.event.eventType as AppOutboundEventType)
        && (includesAll(effective.groups, base.event.requiredGroups)
          || (serverInfoWithoutServer && ACCOUNT_MODE_SERVER_INFO_EVENTS.includes(base.event.eventType as AppOutboundEventType)))
        && await eventSubjectIsVisible({
          serverId: base.event.serverId,
          eventType: base.event.eventType,
          subjectType: base.event.subjectType,
          subjectId: base.event.subjectId,
          groups: effective.groups,
          provenance: base.event.provenance,
          recipient: { clientId: authority.installation.clientId, serverId: authority.installation.serverId },
        }, executor) ? asIs : null;
    }
    if (!shown) {
      await finishDeliveryAttempt({
        deliveryId: claimed.id,
        attemptNumber,
        configRevision: authority.config.revision,
        outcome: "suppressed",
        errorCode: "authority_or_visibility_changed",
        now,
      }, executor);
      summary.suppressed += 1;
      continue;
    }

    const outcome = await sendDeliveryAttempt({
      executor,
      post: input.post,
      now,
      claimed,
      config: authority.config,
      serverId: base.event.serverId,
      eventType: shown.type,
      enqueueTraceparent: base.event.enqueueTraceparent,
      payload: async () => {
        const data = await renderEventData(base.event, authority.installation, executor);
        // A basic-info event sent without `server` (ACCOUNT_MODE_SERVER_INFO_EVENTS)
        // carries nothing beyond the basic-info whitelist: no provenance.
        const basicInfoOnly = spec?.subject === "server" && !includesAll(effective.groups, base.event.requiredGroups);
        return {
          installation_id: authority.installation.id,
          event: {
            id: base.event.id,
            type: shown.type,
            server_id: base.event.serverId,
            occurred_at: base.event.occurredAt.toISOString(),
            subject: await renderEventSubject(base.event, authority.installation, executor),
            provenance: basicInfoOnly ? {} : shown.provenance,
            ...(data ? { data } : {}),
          },
        };
      },
    });
    countOutcome(summary, outcome);
  }
  return summary;
}

export function startAppNotificationDeliveryWorker(input: {
  intervalMs?: number;
  batchSize?: number;
  scheduleEvery?: (fn: () => void, intervalMs: number) => unknown;
  clear?: (handle: unknown) => void;
  tracer?: Tracer;
} = {}) {
  const intervalMs = input.intervalMs ?? 15_000;
  const batchSize = input.batchSize ?? DELIVERY_BATCH_SIZE;
  const tracer = input.tracer ?? noopTracer;
  const ready = primaryJobReady();
  const run = () => {
    if (!ready()) return;
    // Each drain is a root span, with a `server.app_notification_delivery.attempt`
    // child per POST. A failure also records the
    // `server.app_notification_delivery.error` event inside it.
    withTraceRoot(
      tracer,
      "server.app_notification_delivery.drain",
      { surface: "server", kind: "internal", attrs: { batch_size: batchSize } },
      () => drainAppNotificationDeliveries({ batchSize }),
      "server.app_notification_delivery.error",
    ).catch((error) => {
      console.error("[AppNotificationDelivery] drain failed", boundedError(error));
    });
  };
  scheduledDrain = run;
  run();
  const handle = (input.scheduleEvery ?? setClockInterval)(run, intervalMs);
  if (typeof handle === "object" && handle && "unref" in handle && typeof handle.unref === "function") handle.unref();
  return {
    stop() {
      scheduledDrain = null;
      (input.clear ?? clearClockInterval)(handle);
    },
  };
}
