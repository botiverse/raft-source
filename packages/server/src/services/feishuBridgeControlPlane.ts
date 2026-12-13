import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  asServerId,
  effectiveAllowedOAuthScopes,
  FEISHU_APP_ID_PATTERN,
  FEISHU_BRIDGE_CREDENTIAL_PURPOSES,
  FEISHU_BRIDGE_MEMBERS_SCOPE,
  FEISHU_BRIDGE_PROVISIONING_PROTOCOL_VERSION,
  feishuBridgeConnectRequestSchema,
  feishuBridgeReplaceCredentialsRequestSchema,
  type FeishuBridgeChatsResponse,
  type FeishuBridgeGroupMsgStatement,
  type FeishuBridgeOutboundNotesResponse,
  type FeishuBridgePairCheckRequest,
  type FeishuBridgePairCheckResult,
  type FeishuBridgeProvisioningResponse,
} from "@botiverse/raft-shared";
import { and, desc, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";

import { getDb, type Database, type DatabaseExecutor, type DatabaseTransaction } from "../db/index";
import {
  channels,
  externalAppInstallGrantReceipts,
  externalAppIngressEndpoints,
  externalAppInstalls,
  externalAppInstallServerGrants,
  externalAppRegistrations,
  externalAppRegistrationSecrets,
  externalAppServerGrants,
  externalChannelBindings,
  integrationAuditEvents,
  messages,
  oauthClientInstalls,
  oauthClients,
  serverMembers,
  users,
} from "../db/schema";
import { notAgentLoungeChannel } from "./agentLoungeService";
import { currentTextConfirmation } from "./appPromptTextService";
import { endAppCardExecutorsOfInstallation } from "./appCardExecutors";
import { canUserAccessChannel, filterChannelIdsVisibleToHuman } from "./channelService";
import { lockBridgeChannels, type PreparedBindingWrite } from "./externalBridgeChannelExclusivity";
import {
  admitFeishuCredentialEntry,
  admitFeishuPairCheck,
  type FeishuCredentialAdmission,
} from "./feishuBridgeCredentialRateLimit";
import type { FeishuMemberSync, FeishuPendingPairCheck } from "./feishuBridgeMemberSync";
import { endFeishuIngressOnDisconnect } from "./feishuBridgeIngressRetention";
import { feishuBridgeMissingScopes, feishuBridgeUnsentFiles } from "./feishuBridgeMissingScopes";
import type { FeishuApiFailure, FeishuChatDetail, FeishuOpenApi } from "./feishuBridgeOpenApi";
import {
  validFeishuSecretText,
  type FeishuBridgeSecretCipher,
  type FeishuSecretPurpose,
} from "./feishuBridgeSecretCipher";
import type { FeishuTenantTokenCache } from "./feishuBridgeTenantToken";
import { recordIntegrationAuditEvent } from "./integrationAuditService";
import * as messageService from "./messageService";
import { resolveSystemMessageCountsUnread, resolveSystemMessageQuietForPeople } from "./systemMessageHistoryOnly";

// The Feishu bridge's control plane (design "飞书 bridge MVP" v5, section 1):
// an owner or admin connects their own Feishu self-built app (App ID, App
// Secret, Encrypt Key, Verification Token), replaces its credentials,
// disconnects it, and pairs Raft channels with the app's Feishu groups. Its
// own code, not the Slack bridge's (whose app is Raft's single platform app).
//
// Rules this file keeps:
// - Every Feishu call happens before a transaction opens; a transaction only
//   writes rows (Tenny, #botiverse-raft-IM-bridge:#70).
// - A credential is sealed (feishuBridgeSecretCipher) before it is written and
//   never returned, logged or audited: responses carry only "set" and when.
//   Errors are FeishuBridgeError codes; Feishu's own answers stay out of them.
// - Mutations need a server owner or admin; members read a narrowed state;
//   guests are refused.
// - Pairing, unpairing, pausing and resuming post a system message in the
//   Raft channel, committed with the change (channel members learn that the
//   channel's messages go to or stop going to Feishu).

export const FEISHU_BRIDGE_MANIFEST_VERSION = 1;
/** Design 4.2: the scopes and events the customer's app is set up with. */
export const FEISHU_BRIDGE_REQUIRED_CAPABILITIES = [
  "event:im.chat.disbanded_v1",
  "event:im.chat.member.bot.added_v1",
  "event:im.chat.member.bot.deleted_v1",
  // ③ Feishu reactions in Raft: a person's reactions in the group are shown on the Raft message.
  "event:im.message.reaction.created_v1",
  "event:im.message.reaction.deleted_v1",
  "event:im.message.receive_v1",
  "scope:im:chat:readonly",
  "scope:im:message.group_msg",
  // ② inbound (#botiverse-raft-IM-bridge:#81): download the files of messages the bot received; recall events.
  "scope:im:message:readonly",
  // ③ (#81): the bot's reactions on Feishu messages (Raft reactions). Listing a message's reactions needs
  // im:message:readonly above.
  "scope:im:message.reactions:write_only",
  // ③: receive the group's reaction events (above).
  "scope:im:message.reactions:read",
  "scope:im:message:send_as_bot",
  "scope:im:resource",
  "scope:tenant:tenant:readonly",
] as const;
export const FEISHU_BRIDGE_MANIFEST_HASH = createHash("sha256")
  .update(JSON.stringify(FEISHU_BRIDGE_REQUIRED_CAPABILITIES))
  .digest("hex");

export const FEISHU_BINDING_REASON = {
  /** An owner or admin removed the pair. */
  removed: "provisioning_pair_removed",
  /** The connection was disconnected (as the Slack bridge's). */
  unbound: "manager_unbound_workspace",
  /** An owner or admin paused the pair. */
  managerPaused: "manager_paused",
} as const;
export const FEISHU_INSTALL_REAUTH_REASON = "provider_credentials_invalid";
/** A saved pair waits for preflight; enabling it is F7's (design 1.1 step 5). As the Slack bridge's. */
export const FEISHU_BINDING_PENDING_REASON = "provisioning_preflight_pending";
const GRANT_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type FeishuBridgeErrorCode =
  | "not_authorized"
  | "invalid_request"
  | "credentials_invalid"
  | "bot_disabled"
  | "permission_missing"
  | "app_already_registered"
  | "app_reserved_elsewhere"
  | "already_connected"
  | "not_connected"
  | "reauth_required"
  | "state_changed"
  | "channel_unavailable"
  | "channel_already_bridged"
  | "chat_unavailable"
  | "chat_already_paired"
  | "bot_not_in_chat"
  | "membership_unverified"
  | "rate_limited"
  | "pair_check_rate_limited"
  | "callback_unverified"
  | "outbound_unavailable"
  | "limiter_unavailable"
  | "provider_unavailable"
  | "secrets_unavailable";

/** A refusal with a fixed code; its message is the code, never a credential or Feishu's text. */
export class FeishuBridgeError extends Error {
  constructor(readonly code: FeishuBridgeErrorCode, readonly retryAfterSeconds?: number) {
    super(`Feishu bridge: ${code}`);
    this.name = "FeishuBridgeError";
  }
}

/**
 * `state_changed` because the connection a pair was written for (`expectedConnection`, its statement included) is not
 * the current one any more: a reconnect while the pair was made. Answers as `state_changed` everywhere; a channel's
 * change says it apart (`connection_changed`).
 */
export class FeishuBridgeConnectionChangedError extends FeishuBridgeError {
  constructor() {
    super("state_changed");
    this.name = "FeishuBridgeConnectionChangedError";
  }
}

export interface FeishuBridgeRequestAuthority {
  serverId: string;
  requestingUserId: string;
}

/** A mutation's answer plus the system messages it committed, broadcast by the caller after commit. */
export interface FeishuBridgeMutation {
  response: FeishuBridgeProvisioningResponse;
  notices: Array<typeof messages.$inferSelect>;
  /**
   * Pair, unpair, pause and resume: the binding as this request's own transaction wrote it (id and new epoch), so a
   * caller never takes it from the later read in `response` (a concurrent change can already be there).
   */
  binding?: { id: string; bindingEpoch: number };
}

export interface FeishuBridgeControlPlane {
  load(input: FeishuBridgeRequestAuthority): Promise<FeishuBridgeProvisioningResponse>;
  /**
   * `request` is the request body as received: it is parsed only after the
   * owner/admin check and the rate limit, so a malformed submission counts
   * against both budgets like any other attempt.
   */
  connect(input: FeishuBridgeRequestAuthority & { request: unknown }): Promise<FeishuBridgeMutation>;
  /** As connect: the raw body, parsed after the check and the rate limit. */
  replaceCredentials(input: FeishuBridgeRequestAuthority & { request: unknown }): Promise<FeishuBridgeMutation>;
  disconnect(input: FeishuBridgeRequestAuthority & { expectedRegistrationId: string; expectedConnectionEpoch: number }): Promise<FeishuBridgeMutation>;
  listChats(input: FeishuBridgeRequestAuthority): Promise<FeishuBridgeChatsResponse>;
  /**
   * ②: managers only; scopes the connected app was last seen to lack, and recent messages sent without some files.
   * `readScope`: the page asked about the inbound read scope too (absent: the answer a page from before it parses);
   * `membersScope`: about the group member list's scope too (#82), the same way.
   * `expected`: only for this connection (registration and epoch); another one now refuses with `state_changed`.
   */
  outboundNotes(input: FeishuBridgeRequestAuthority & {
    readScope?: boolean;
    membersScope?: boolean;
    expected?: { registrationId: string; connectionEpoch: number };
  }): Promise<FeishuBridgeOutboundNotesResponse>;
  pair(input: FeishuBridgePairInput): Promise<FeishuBridgeMutation>;
  unpair(input: FeishuBridgeRequestAuthority & { bindingId: string; expectedBindingEpoch: number }): Promise<FeishuBridgeMutation>;
  /**
   * `pair` and `unpair` as one write each, their reads (Feishu's included) done, for a transaction the caller opens:
   * a channel's link replaced in one transaction (#87 option A; externalBridgeChannelExclusivity.ts). Their checks
   * are `pair`'s and `unpair`'s own, inside that transaction.
   */
  preparePair(input: FeishuBridgePairInput): Promise<PreparedBindingWrite<FeishuBridgeBindingWrite>>;
  prepareUnpair(input: FeishuBridgeRequestAuthority & { bindingId: string; expectedBindingEpoch: number }): Promise<PreparedBindingWrite<FeishuBridgeBindingWrite>>;
  pause(input: FeishuBridgeRequestAuthority & { bindingId: string; expectedBindingEpoch: number }): Promise<FeishuBridgeMutation>;
  resume(input: FeishuBridgeRequestAuthority & { bindingId: string; expectedBindingEpoch: number }): Promise<FeishuBridgeMutation>;
  /** F6b, design 1.1 step 5: check pairs waiting for their first enable; writes nothing. */
  preflight(input: FeishuBridgeRequestAuthority & FeishuBridgePairCheckRequest): Promise<FeishuBridgePairCheckMutation>;
  /** F6b: check and, pair by pair, enable for the first time (the owner's or admin's group_msg statement recorded). */
  /**
   * `groupMsgStatementEventId`: the connection's statement it enables with (channel settings' link, #87), named on the
   * audit row; absent, the statement is this request's own (the card's per-pair enable).
   */
  enable(input: FeishuBridgeRequestAuthority & FeishuBridgePairCheckRequest & {
    groupMsgApprovalConfirmed: true;
    groupMsgStatementEventId?: string;
  }): Promise<FeishuBridgePairCheckMutation>;
  /**
   * The owner's or admin's statement that Feishu approved im:message.group_msg, once for the connection they saw
   * (Tenny, #botiverse-raft-IM-bridge:367b2938 bcc9e2f2): an audit row on the registration, who and when.
   */
  stateGroupMsgApproval(input: FeishuBridgeRequestAuthority & { expectedRegistrationId: string; expectedConnectionEpoch: number }): Promise<FeishuBridgeGroupMsgStatement>;
}

/**
 * A pair to save. `expectedConnection`: only on this connection (registration and epoch), with the group_msg
 * statement the caller checked for it (`groupMsgStatementEventId`) still covering it, read again inside the write;
 * anything else refuses with `state_changed`, before or inside the write.
 */
export type FeishuBridgePairInput = FeishuBridgeRequestAuthority & {
  raftChannelId: string;
  feishuChatId: string;
  expectedConnection?: { registrationId: string; connectionEpoch: number; groupMsgStatementEventId?: string };
};

/** One binding write's result: the notice it committed in the channel, and the binding as it wrote it (id, new epoch). */
export interface FeishuBridgeBindingWrite {
  notices: Array<typeof messages.$inferSelect>;
  binding: { id: string; bindingEpoch: number };
}

/** Preflight's or enable's answer: the state after, the notices committed, and a result per pair. */
export interface FeishuBridgePairCheckMutation extends FeishuBridgeMutation {
  results: Array<{ bindingId: string; result: FeishuBridgePairCheckResult }>;
}

/** What the operations that reach Feishu or a secret need; absent, they answer `secrets_unavailable`. */
export interface FeishuBridgeCredentialRuntime {
  environment: "test" | "production";
  /** `https://<api origin>/api/im-bridges/feishu/events`; a registration's callback URL is this plus `/<endpointId>`. */
  eventsBaseUrl: string;
  cipher: FeishuBridgeSecretCipher;
  api: FeishuOpenApi;
  tokens: FeishuTenantTokenCache;
}

export interface FeishuBridgeControlPlaneDependencies {
  db?: Database;
  /**
   * Null when the secret keyring or callback configuration is missing or
   * invalid: reading the state, disconnecting, unpairing and pausing still
   * work (they touch no secret and no Feishu API), so a server can always
   * take its connection down.
   */
  credentials: FeishuBridgeCredentialRuntime | null;
  admitCredentialEntry?: (input: { serverId: string; userId: string }) => Promise<FeishuCredentialAdmission>;
  /** F6b: preflight's and enable's own per-server budget. */
  admitPairCheck?: (input: { serverId: string }) => Promise<FeishuCredentialAdmission>;
  /**
   * F6b: the group checks of pending pairs (F4b's member sync: its group verdict and `chat-read` lock).
   * Absent (no keyring), preflight and enable answer `secrets_unavailable`.
   */
  pairChecks?: Pick<FeishuMemberSync, "checkPendingPair"> | null;
  /** #82: whether the member sync's latest group member list was refused for a missing scope (outbound notes). */
  memberNotes?: Pick<FeishuMemberSync, "membersScopeMissing"> | null;
  /**
   * Whether this process sends Feishu messages (F5's outbound runtime). A first enable waits for it
   * (peng #74): otherwise the card would announce two-way sync while only inbound runs. Absent: false.
   */
  outboundReady?: () => boolean;
  now?: () => Date;
}

type Registration = typeof externalAppRegistrations.$inferSelect;
type Install = typeof externalAppInstalls.$inferSelect;
type Binding = typeof externalChannelBindings.$inferSelect;
type Executor = Database | DatabaseExecutor | DatabaseTransaction;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertAuthority(input: FeishuBridgeRequestAuthority): void {
  if (!UUID_PATTERN.test(input.serverId) || !UUID_PATTERN.test(input.requestingUserId)) {
    throw new FeishuBridgeError("invalid_request");
  }
}

async function serverRole(executor: Executor, input: FeishuBridgeRequestAuthority, lock: boolean) {
  const query = executor.select({ role: serverMembers.role }).from(serverMembers)
    .where(and(eq(serverMembers.serverId, input.serverId), eq(serverMembers.userId, input.requestingUserId)))
    .limit(1);
  const [membership] = lock ? await query.for("update") : await query;
  return membership?.role ?? null;
}

/** Owner or admin; `lock` holds the membership row for the transaction. */
async function requireManager(executor: Executor, input: FeishuBridgeRequestAuthority, lock = false): Promise<void> {
  assertAuthority(input);
  const role = await serverRole(executor, input, lock);
  if (role !== "owner" && role !== "admin") throw new FeishuBridgeError("not_authorized");
}

/** Any member but a guest. */
async function requireReader(executor: Executor, input: FeishuBridgeRequestAuthority): Promise<"manager" | "member"> {
  assertAuthority(input);
  const role = await serverRole(executor, input, false);
  if (!role || role === "guest") throw new FeishuBridgeError("not_authorized");
  return role === "owner" || role === "admin" ? "manager" : "member";
}

/** The server's one active Feishu registration (design 1.1: at most one). */
async function activeRegistration(executor: Executor, serverId: string, lock = false): Promise<Registration | null> {
  const query = executor.select().from(externalAppRegistrations).where(and(
    eq(externalAppRegistrations.provider, "feishu"),
    eq(externalAppRegistrations.ownerServerId, serverId),
    eq(externalAppRegistrations.state, "active"),
  )).limit(1);
  const [row] = lock ? await query.for("update") : await query;
  return row ?? null;
}

async function currentInstall(executor: Executor, registrationId: string, lock = false): Promise<Install | null> {
  const query = executor.select().from(externalAppInstalls).where(and(
    eq(externalAppInstalls.registrationId, registrationId),
    eq(externalAppInstalls.provider, "feishu"),
    ne(externalAppInstalls.state, "revoked"),
  )).orderBy(desc(externalAppInstalls.updatedAt)).limit(1);
  const [row] = lock ? await query.for("update") : await query;
  return row ?? null;
}

/**
 * The Feishu connection current now, as `load` names it (its registration and connection epoch); null when there is
 * none. A summary built from several reads checks it last: the same pair as its first read means no reconnect or
 * replacement landed between them (an epoch only grows).
 */
export async function currentFeishuConnection(executor: Executor, serverId: string): Promise<{ registrationId: string; connectionEpoch: number } | null> {
  const registration = await activeRegistration(executor, serverId);
  const install = registration ? await currentInstall(executor, registration.id) : null;
  if (!registration || !install || (install.state !== "active" && install.state !== "reauth_required")) return null;
  return { registrationId: registration.id, connectionEpoch: install.connectionEpoch };
}

/** The latest group_msg statement made for this connection (registration and connection epoch); null without one. */
export async function latestFeishuGroupMsgStatement(executor: Executor, input: {
  serverId: string;
  registrationId: string;
  connectionEpoch: number;
}): Promise<(FeishuBridgeGroupMsgStatement & { auditEventId: string }) | null> {
  const [row] = await executor.select({
    id: integrationAuditEvents.id,
    actorId: integrationAuditEvents.actorId,
    createdAt: integrationAuditEvents.createdAt,
  }).from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.serverId, input.serverId),
    eq(integrationAuditEvents.eventType, "im_bridge.feishu_group_msg_stated"),
    eq(integrationAuditEvents.outcome, "success"),
    eq(integrationAuditEvents.targetId, input.registrationId),
    sql`${integrationAuditEvents.metadata}->>'connectionEpoch' = ${String(input.connectionEpoch)}`,
  )).orderBy(desc(integrationAuditEvents.createdAt)).limit(1);
  if (!row?.actorId) return null;
  return { auditEventId: row.id, byUserId: row.actorId, at: row.createdAt.toISOString() };
}

/** Whether this audit row is a statement made for this connection (registration and connection epoch). */
async function groupMsgStatementHolds(executor: Executor, input: {
  serverId: string;
  eventId: string;
  registrationId: string;
  connectionEpoch: number;
}): Promise<boolean> {
  const [row] = await executor.select({ id: integrationAuditEvents.id }).from(integrationAuditEvents).where(and(
    eq(integrationAuditEvents.id, input.eventId),
    eq(integrationAuditEvents.serverId, input.serverId),
    eq(integrationAuditEvents.eventType, "im_bridge.feishu_group_msg_stated"),
    eq(integrationAuditEvents.outcome, "success"),
    eq(integrationAuditEvents.targetId, input.registrationId),
    sql`${integrationAuditEvents.metadata}->>'connectionEpoch' = ${String(input.connectionEpoch)}`,
  )).limit(1);
  return Boolean(row);
}

function liveBindingStates() {
  return ["active", "paused", "quarantined"] as const;
}

function connectRefusalFromApi(failure: FeishuApiFailure, refused: FeishuBridgeErrorCode): FeishuBridgeError {
  return new FeishuBridgeError(failure.kind === "refused" ? refused : "provider_unavailable");
}

/** A Feishu group name for a system message: one line, no backticks, at most 80 characters, inside a code span. */
export function feishuChatNameForNotice(name: string | null): string {
  const cleaned = (name ?? "").replace(/[\u0000-\u001f\u007f`]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 80);
  return cleaned ? `\`${cleaned}\`` : "a Feishu group";
}

export function feishuPairingNoticeText(input: {
  change: "paired" | "enabled" | "unpaired" | "paused" | "resumed" | "disconnected";
  actorName: string;
  chatName?: string | null;
}): string {
  const actor = input.actorName.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 120) || "An admin";
  switch (input.change) {
    case "paired":
      return `${actor} paired this channel with the Feishu group ${feishuChatNameForNotice(input.chatName ?? null)}. Once syncing is turned on, messages here are copied to Feishu, and the group's messages are copied here.`;
    case "enabled":
      return `${actor} turned on syncing this channel with the Feishu group ${feishuChatNameForNotice(input.chatName ?? null)}: messages here are copied to Feishu, and the group's messages are copied here, including those it sent since pairing (up to 30 days).`;
    case "unpaired":
      return `${actor} unpaired this channel from its Feishu group: messages no longer sync with Feishu.`;
    case "paused":
      return `${actor} paused syncing this channel with its Feishu group.`;
    case "resumed":
      return `${actor} resumed syncing this channel with the Feishu group ${feishuChatNameForNotice(input.chatName ?? null)}: messages here are copied to Feishu again, and the group's messages are copied here.`;
    case "disconnected":
      return `${actor} disconnected Feishu from this server: this channel no longer syncs with its Feishu group.`;
  }
}

/**
 * Commit the channel's system message for a pairing change in the caller's
 * transaction (the message and its inbox facts), so the change and the
 * notice land together; the caller broadcasts it after commit.
 */
async function commitPairingNotice(tx: DatabaseTransaction, input: {
  channelId: string;
  actorUserId: string;
  text: string;
  countsUnread: boolean;
  quietForPeople: boolean;
  randomId: string;
}): Promise<typeof messages.$inferSelect> {
  const causalActor = { type: "user" as const, id: input.actorUserId };
  const notice = await messageService.createMessage(input.channelId, "user", "system", input.text, "system", undefined, {
    randomId: input.randomId,
    systemSubtype: "im_bridge.feishu_pairing",
    causalActorType: causalActor.type,
    causalActorId: causalActor.id,
    countsUnread: input.countsUnread,
    quietForPeople: input.quietForPeople,
  }, tx);
  await messageService.recordInboxFactsForPersistedMessages([{ message: notice, causalActor }], {
    inboxFactPolicy: {
      mode: "record",
      producer: "im_bridge.feishu_pairing",
      reason: "channel members learn the channel's messages now sync, or stop syncing, with Feishu",
    },
    executor: tx,
  });
  return notice;
}

/** The system subtype (and inbox-fact producer) of a pair change the Feishu group itself caused. */
export const FEISHU_PAIR_STATE_PRODUCER = "im_bridge.feishu_pair_state" as const;
export const FEISHU_PAIR_STATE_FACT_REASON = "channel members learn the Feishu group paused or resumed syncing with this channel";

/**
 * A pair's state changed because of the Feishu group itself (design 4.4: the
 * bot removed or added back, the group disbanded or made external), written
 * by the Feishu inbound worker in the transaction that changes the binding.
 * No Raft person did it, so it has no causal actor and everyone reads it as
 * new (its own producer, im_bridge.feishu_pair_state).
 */
export async function commitFeishuLifecycleNotice(tx: DatabaseTransaction, input: {
  channelId: string;
  text: string;
  countsUnread: boolean;
  quietForPeople: boolean;
  randomId: string;
}): Promise<typeof messages.$inferSelect> {
  const notice = await messageService.createMessage(input.channelId, "user", "system", input.text, "system", undefined, {
    randomId: input.randomId,
    systemSubtype: FEISHU_PAIR_STATE_PRODUCER,
    countsUnread: input.countsUnread,
    quietForPeople: input.quietForPeople,
  }, tx);
  await messageService.recordInboxFactsForPersistedMessages([notice], {
    inboxFactPolicy: { mode: "record", producer: FEISHU_PAIR_STATE_PRODUCER, reason: FEISHU_PAIR_STATE_FACT_REASON },
    executor: tx,
  });
  return notice;
}

/** The flags such a notice on this server is written with. */
export async function feishuPairStateNoticeFlags(serverId: string): Promise<{ countsUnread: boolean; quietForPeople: boolean }> {
  return {
    countsUnread: await resolveSystemMessageCountsUnread(FEISHU_PAIR_STATE_PRODUCER, serverId),
    quietForPeople: await resolveSystemMessageQuietForPeople(FEISHU_PAIR_STATE_PRODUCER, serverId),
  };
}

/**
 * The install needs new credentials (design 3.3): Feishu refused the App ID /
 * App Secret. Writes `reauth_required` (reason provider_credentials_invalid)
 * and the `im_bridge.feishu_reauth_required` audit event, once per change.
 * F5's sender calls this; so do the control plane's own token reads.
 */
export async function markFeishuInstallReauthRequired(db: Database, input: {
  registrationId: string;
  installId: string;
  /** The connection the refused token was for: a reconnect since (epoch + 1) is not touched. */
  connectionEpoch: number;
  /** The App Secret row and revision the refused token request used: a replaced or re-entered secret is not touched. */
  appSecretRowId: string;
  appSecretRevision: number;
  reasonCode: string;
  now: Date;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [registration] = await tx.select().from(externalAppRegistrations)
      .where(and(
        eq(externalAppRegistrations.id, input.registrationId),
        eq(externalAppRegistrations.provider, "feishu"),
        eq(externalAppRegistrations.state, "active"),
      ))
      .for("share").limit(1);
    if (!registration?.ownerServerId) return false;
    const [secret] = await tx.select({ id: externalAppRegistrationSecrets.id, revision: externalAppRegistrationSecrets.secretRevision })
      .from(externalAppRegistrationSecrets)
      .where(and(
        eq(externalAppRegistrationSecrets.registrationId, input.registrationId),
        eq(externalAppRegistrationSecrets.purpose, "feishu_app_secret"),
      )).for("share").limit(1);
    // A late answer about an earlier secret or connection changes nothing.
    if (!secret || secret.id !== input.appSecretRowId || secret.revision !== input.appSecretRevision) return false;
    const [changed] = await tx.update(externalAppInstalls).set({
      state: "reauth_required",
      stateReason: FEISHU_INSTALL_REAUTH_REASON,
      updatedAt: input.now,
    }).where(and(
      eq(externalAppInstalls.id, input.installId),
      eq(externalAppInstalls.registrationId, input.registrationId),
      eq(externalAppInstalls.connectionEpoch, input.connectionEpoch),
      eq(externalAppInstalls.state, "active"),
    )).returning({ id: externalAppInstalls.id });
    if (!changed) return false;
    await recordIntegrationAuditEvent({
      serverId: registration.ownerServerId,
      eventType: "im_bridge.feishu_reauth_required",
      outcome: "success",
      source: "system",
      actor: { type: "system" },
      target: { type: "external_app_install", id: input.installId },
      metadata: {
        registrationId: input.registrationId,
        providerAppId: registration.providerAppId,
        installId: input.installId,
        // Only a code such as `feishu_10015`; never Feishu's message text.
        reason: /^[a-z0-9_:]{1,80}$/u.test(input.reasonCode) ? input.reasonCode : "feishu_credentials_invalid",
        credentials: secret ? [{ purpose: "feishu_app_secret", revision: secret.revision }] : [],
      },
    }, tx);
    return true;
  });
}

export function createFeishuBridgeControlPlane(dependencies: FeishuBridgeControlPlaneDependencies): FeishuBridgeControlPlane {
  const db = dependencies.db ?? getDb();
  const now = dependencies.now ?? (() => new Date());
  const admit = dependencies.admitCredentialEntry ?? admitFeishuCredentialEntry;
  const admitPairCheck = dependencies.admitPairCheck ?? admitFeishuPairCheck;
  if (dependencies.credentials) {
    const url = new URL(dependencies.credentials.eventsBaseUrl);
    if (dependencies.credentials.environment === "production" && url.protocol !== "https:") {
      throw new Error("Feishu bridge events base URL must be https");
    }
  }
  /** The keyring, Feishu API and token cache, or `secrets_unavailable` (503). */
  const runtime = (): FeishuBridgeCredentialRuntime & { eventsBaseUrl: string } => {
    if (!dependencies.credentials) throw new FeishuBridgeError("secrets_unavailable");
    return { ...dependencies.credentials, eventsBaseUrl: dependencies.credentials.eventsBaseUrl.replace(/\/+$/u, "") };
  };

  const admitEntry = async (input: FeishuBridgeRequestAuthority) => {
    const admission = await admit({ serverId: input.serverId, userId: input.requestingUserId });
    if (admission.admitted) return;
    if (admission.reason === "rate_limited") throw new FeishuBridgeError("rate_limited", admission.retryAfterSeconds);
    throw new FeishuBridgeError("limiter_unavailable");
  };

  const actorName = async (userId: string): Promise<string> => {
    const [user] = await db.select({ name: users.name, displayName: users.displayName }).from(users)
      .where(eq(users.id, userId)).limit(1);
    return user?.displayName?.trim() || user?.name?.trim() || "An admin";
  };

  const noticeFlags = async (serverId: string) => ({
    countsUnread: await resolveSystemMessageCountsUnread("im_bridge.feishu_pairing", serverId),
    quietForPeople: await resolveSystemMessageQuietForPeople("im_bridge.feishu_pairing", serverId),
  });

  /** A token for this connection, or the refusal the caller answers with. */
  const tokenFor = async (install: Install): Promise<string> => {
    const result = await runtime().tokens.acquire(install.registrationId);
    switch (result.kind) {
      case "token":
        return result.token;
      case "registration_inactive":
        throw new FeishuBridgeError("not_connected");
      case "secret_unreadable":
        throw new FeishuBridgeError("secrets_unavailable");
      case "credentials_invalid":
        await markFeishuInstallReauthRequired(db, {
          registrationId: install.registrationId,
          installId: install.id,
          connectionEpoch: install.connectionEpoch,
          appSecretRowId: result.appSecretRowId,
          appSecretRevision: result.appSecretRevision,
          reasonCode: result.reasonCode,
          now: now(),
        });
        throw new FeishuBridgeError("reauth_required");
      case "credentials_changed":
        // Replaced or reconnected elsewhere while this request was out: the person refreshes and tries again.
        throw new FeishuBridgeError("state_changed");
      case "unavailable":
        throw new FeishuBridgeError("provider_unavailable");
    }
  };

  /** Read one chat with a fresh token if Feishu refused the cached one. */
  const readChat = async (install: Install, chatId: string): Promise<FeishuChatDetail> => {
    const { api, tokens } = runtime();
    let result = await api.getChat(await tokenFor(install), chatId);
    if (!result.ok && result.kind === "token_invalid") {
      tokens.invalidate(install.registrationId);
      result = await api.getChat(await tokenFor(install), chatId);
    }
    if (!result.ok) {
      throw new FeishuBridgeError(result.kind === "refused" ? "chat_unavailable" : "provider_unavailable");
    }
    // MVP pairs only tenant-internal groups (design 0, 1.1 step 4).
    if (result.value.external) throw new FeishuBridgeError("chat_unavailable");
    return result.value;
  };

  /** The active registration and its usable install, or the refusal. */
  const requireConnection = async (serverId: string): Promise<{ registration: Registration; install: Install }> => {
    const registration = await activeRegistration(db, serverId);
    if (!registration) throw new FeishuBridgeError("not_connected");
    const install = await currentInstall(db, registration.id);
    if (!install) throw new FeishuBridgeError("not_connected");
    if (install.state === "reauth_required") throw new FeishuBridgeError("reauth_required");
    if (install.state !== "active") throw new FeishuBridgeError("state_changed");
    return { registration, install };
  };

  const load = async (input: FeishuBridgeRequestAuthority): Promise<FeishuBridgeProvisioningResponse> => {
    const viewer = await requireReader(db, input);
    const registration = await activeRegistration(db, input.serverId);
    const install = registration ? await currentInstall(db, registration.id) : null;
    if (!registration || !install || (install.state !== "active" && install.state !== "reauth_required")) {
      return { protocolVersion: FEISHU_BRIDGE_PROVISIONING_PROTOCOL_VERSION, viewer, connection: null, pairs: [] };
    }
    const bindings = await db.select().from(externalChannelBindings).where(and(
      eq(externalChannelBindings.serverId, input.serverId),
      eq(externalChannelBindings.registrationId, registration.id),
      eq(externalChannelBindings.installId, install.id),
      inArray(externalChannelBindings.state, [...liveBindingStates()]),
    )).orderBy(externalChannelBindings.createdAt);
    const visible = viewer === "manager"
      ? new Set(bindings.map((binding) => binding.channelId))
      : await filterChannelIdsVisibleToHuman(input.serverId, input.requestingUserId, bindings.map((binding) => binding.channelId), db);
    let callbackUrl: string | null = null;
    let callbackVerifiedAt: Date | null = null;
    const credentials: NonNullable<FeishuBridgeProvisioningResponse["connection"]>["credentials"] = [];
    if (viewer === "manager") {
      const [endpoint] = await db.select().from(externalAppIngressEndpoints)
        .where(eq(externalAppIngressEndpoints.registrationId, registration.id)).limit(1);
      callbackUrl = endpoint?.state === "active" ? endpoint.exactRequestUrl : null;
      callbackVerifiedAt = endpoint?.state === "active" ? endpoint.urlVerifiedAt : null;
      // Only purpose, revision and time: the sealed values are never selected here.
      const rows = await db.select({
        purpose: externalAppRegistrationSecrets.purpose,
        secretRevision: externalAppRegistrationSecrets.secretRevision,
        updatedAt: externalAppRegistrationSecrets.updatedAt,
      }).from(externalAppRegistrationSecrets).where(eq(externalAppRegistrationSecrets.registrationId, registration.id));
      for (const purpose of FEISHU_BRIDGE_CREDENTIAL_PURPOSES) {
        const row = rows.find((candidate) => candidate.purpose === purpose);
        credentials.push({
          purpose,
          set: Boolean(row),
          updatedAt: row ? row.updatedAt.toISOString() : null,
          // A replaced Encrypt Key or Token is proven only by a verified Feishu callback (1.2).
          awaitingVerification: Boolean(row && purpose !== "feishu_app_secret" && row.secretRevision > 1
            && (!callbackVerifiedAt || callbackVerifiedAt < row.updatedAt)),
        });
      }
    }
    return {
      protocolVersion: FEISHU_BRIDGE_PROVISIONING_PROTOCOL_VERSION,
      viewer,
      ...(viewer === "manager" ? {
        outboundReady: dependencies.outboundReady?.() ?? false,
      } : {}),
      connection: {
        registrationId: registration.id,
        appId: registration.providerAppId,
        tenantName: install.workspaceName,
        installState: install.state === "reauth_required" ? "reauth_required" : "active",
        connectionEpoch: install.connectionEpoch,
        callbackUrl,
        callbackVerifiedAt: callbackVerifiedAt ? callbackVerifiedAt.toISOString() : null,
        credentials,
      },
      pairs: bindings.filter((binding) => visible.has(binding.channelId)).map((binding) => ({
        bindingId: binding.id,
        bindingEpoch: binding.bindingEpoch,
        raftChannelId: binding.channelId,
        feishuChatId: binding.providerConversationId,
        state: binding.state as "active" | "paused" | "quarantined",
        stateReason: binding.stateReason,
      })),
    };
  };

  const sealAll = (cipher: FeishuBridgeSecretCipher, authority: { registrationId: string; ownerServerId: string; providerAppId: string }, values: Array<{
    purpose: FeishuSecretPurpose; value: string; revision: number;
  }>) => values.map((entry) => ({
    purpose: entry.purpose,
    revision: entry.revision,
    sealed: cipher.seal({ ...authority, secretPurpose: entry.purpose, secretRevision: entry.revision }, entry.value),
  }));

  const controlPlane: FeishuBridgeControlPlane = {
    load,

    async connect(authority) {
      await requireManager(db, authority);
      const { api, tokens, environment, eventsBaseUrl, cipher } = runtime();
      await admitEntry(authority);
      const parsed = feishuBridgeConnectRequestSchema.safeParse(authority.request);
      if (
        !parsed.success
        || !FEISHU_APP_ID_PATTERN.test(parsed.data.appId)
        || !validFeishuSecretText(parsed.data.appSecret)
        || !validFeishuSecretText(parsed.data.encryptKey)
        || !validFeishuSecretText(parsed.data.verificationToken)
      ) throw new FeishuBridgeError("invalid_request");
      const input = { serverId: authority.serverId, requestingUserId: authority.requestingUserId, ...parsed.data };
      if (await activeRegistration(db, input.serverId)) throw new FeishuBridgeError("already_connected");

      // Feishu first, outside any transaction (1.1 steps 2-4).
      const token = await api.requestTenantToken({ appId: input.appId, appSecret: input.appSecret });
      if (token.kind !== "token") {
        // A definitive answer naming an error code (not a 5xx, not a lost request) refuses the credentials.
        const definitive = token.kind === "credentials_invalid"
          || (token.kind === "transient_failure" && /^feishu_\d+$/u.test(token.reasonCode));
        throw new FeishuBridgeError(definitive ? "credentials_invalid" : "provider_unavailable");
      }
      const bot = await api.getBotInfo(token.token);
      if (!bot.ok) throw connectRefusalFromApi(bot, "bot_disabled");
      const tenant = await api.getTenant(token.token);
      if (!tenant.ok) throw connectRefusalFromApi(tenant, "permission_missing");
      const at = now();

      const registrationId = await db.transaction(async (tx) => {
        await requireManager(tx, input, true);
        // One connect at a time per server (two admins, two App IDs): at most one active registration (1.1).
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`feishu-bridge-connect:${input.serverId}`}, 0))`);
        const owned = await tx.select().from(externalAppRegistrations).where(and(
          eq(externalAppRegistrations.provider, "feishu"),
          eq(externalAppRegistrations.ownerServerId, input.serverId),
        )).for("update");
        if (owned.some((row) => row.state === "active")) throw new FeishuBridgeError("already_connected");
        const [sameApp] = await tx.select().from(externalAppRegistrations).where(and(
          eq(externalAppRegistrations.provider, "feishu"),
          eq(externalAppRegistrations.environment, environment),
          eq(externalAppRegistrations.providerAppId, input.appId),
        )).for("update").limit(1);
        // The App Secret was just proven: the person controls this app, so saying it is taken leaks nothing (1.1).
        // A registration disconnected on its server still holds the App ID (design 1.5 adds removing it): say so
        // rather than "disconnect it there", which that server has already done.
        if (sameApp && sameApp.ownerServerId !== input.serverId) {
          throw new FeishuBridgeError(sameApp.state === "active" ? "app_already_registered" : "app_reserved_elsewhere");
        }
        const reused = sameApp ?? null;
        const id = reused?.id ?? randomUUID();

        let clientRowId: string;
        if (reused) {
          clientRowId = reused.oauthClientId;
        } else {
          const [client] = await tx.insert(oauthClients).values({
            serverId: input.serverId,
            clientId: `feishu-bridge:${id}`,
            clientSecretHash: sha256(randomBytes(32).toString("base64url")),
            appType: "server_local",
            publishStatus: "private",
            name: "Feishu Bridge",
            description: "This server's Feishu self-built app, connected through the Feishu bridge",
            allowedScopes: [],
            enabled: true,
            humanMarketplaceVisible: false,
            createdByUserId: input.requestingUserId,
            createdAt: at,
            updatedAt: at,
          }).returning({ id: oauthClients.id });
          if (!client) throw new FeishuBridgeError("state_changed");
          clientRowId = client.id;
        }

        const registrationValues = {
          state: "active" as const,
          providerOAuthClientId: input.appId,
          capabilityManifestVersion: FEISHU_BRIDGE_MANIFEST_VERSION,
          capabilityManifestHash: FEISHU_BRIDGE_MANIFEST_HASH,
          requiredCapabilities: [...FEISHU_BRIDGE_REQUIRED_CAPABILITIES],
          updatedAt: at,
        };
        if (reused) {
          await tx.update(externalAppRegistrations).set(registrationValues).where(eq(externalAppRegistrations.id, id));
        } else {
          try {
            await tx.insert(externalAppRegistrations).values({
              id,
              oauthClientId: clientRowId,
              provider: "feishu",
              environment,
              distribution: "customer_self_built",
              ownerServerId: input.serverId,
              providerAppId: input.appId,
              createdAt: at,
              ...registrationValues,
            });
          } catch (error) {
            if (isUniqueViolation(error)) throw new FeishuBridgeError("app_already_registered");
            throw error;
          }
        }

        // The server's grant.
        const [existingGrant] = await tx.select().from(externalAppServerGrants).where(and(
          eq(externalAppServerGrants.serverId, input.serverId),
          eq(externalAppServerGrants.registrationId, id),
        )).for("update").limit(1);
        const grantValues = {
          state: "active" as const,
          grantedManifestVersion: FEISHU_BRIDGE_MANIFEST_VERSION,
          grantedManifestHash: FEISHU_BRIDGE_MANIFEST_HASH,
          grantedCapabilities: [...FEISHU_BRIDGE_REQUIRED_CAPABILITIES],
          grantedByType: "human" as const,
          grantedById: input.requestingUserId,
          revokedAt: null,
          revokeReason: null,
          updatedAt: at,
        };
        let grant: typeof externalAppServerGrants.$inferSelect;
        if (existingGrant) {
          [grant] = await tx.update(externalAppServerGrants).set({ ...grantValues, grantEpoch: existingGrant.grantEpoch + 1 })
            .where(eq(externalAppServerGrants.id, existingGrant.id)).returning() as [typeof externalAppServerGrants.$inferSelect];
        } else {
          [grant] = await tx.insert(externalAppServerGrants).values({
            serverId: input.serverId, registrationId: id, grantEpoch: 1, createdAt: at, ...grantValues,
          }).returning() as [typeof externalAppServerGrants.$inferSelect];
        }

        // Three sealed secrets (1.2). A disconnect deleted any earlier rows; new rows, new ids.
        await tx.delete(externalAppRegistrationSecrets).where(eq(externalAppRegistrationSecrets.registrationId, id));
        const sealed = sealAll(cipher, { registrationId: id, ownerServerId: input.serverId, providerAppId: input.appId }, [
          { purpose: "feishu_app_secret", value: input.appSecret, revision: 1 },
          { purpose: "feishu_encrypt_key", value: input.encryptKey, revision: 1 },
          { purpose: "feishu_verification_token", value: input.verificationToken, revision: 1 },
        ]);
        await tx.insert(externalAppRegistrationSecrets).values(sealed.map((entry) => ({
          registrationId: id,
          purpose: entry.purpose,
          encryptedSecretRef: entry.sealed.encryptedSecretRef,
          envelopeKeyId: entry.sealed.envelopeKeyId,
          aadVersion: entry.sealed.aadVersion,
          secretRevision: entry.revision,
          createdAt: at,
          updatedAt: at,
        })));

        // The callback endpoint: kept across a reconnect (the same URL), proven again by a new challenge.
        const [endpoint] = await tx.select().from(externalAppIngressEndpoints)
          .where(eq(externalAppIngressEndpoints.registrationId, id)).for("update").limit(1);
        if (endpoint) {
          await tx.update(externalAppIngressEndpoints).set({
            state: "active",
            endpointRevision: endpoint.endpointRevision + 1,
            signingSecretRevision: 1,
            urlVerifiedAt: null,
            updatedAt: at,
          }).where(eq(externalAppIngressEndpoints.id, endpoint.id));
        } else {
          const endpointId = randomUUID();
          await tx.insert(externalAppIngressEndpoints).values({
            id: endpointId,
            registrationId: id,
            environment,
            exactRequestUrl: `${eventsBaseUrl}/${endpointId}`,
            state: "active",
            endpointRevision: 1,
            signingSecretRevision: 1,
            createdAt: at,
            updatedAt: at,
          });
        }

        // The tenant install (one per registration: a self-built app lives in one tenant).
        const installs = await tx.select().from(externalAppInstalls)
          .where(eq(externalAppInstalls.registrationId, id)).for("update");
        if (installs.some((row) => row.state !== "revoked" && row.providerAuthorityId !== tenant.value.tenantKey)) {
          throw new FeishuBridgeError("state_changed");
        }
        const priorInstall = installs.find((row) => row.providerAuthorityId === tenant.value.tenantKey);
        const installValues = {
          serverId: input.serverId,
          serverGrantId: grant.id,
          grantEpoch: grant.grantEpoch,
          state: "active" as const,
          stateReason: null,
          installedScopes: [...FEISHU_BRIDGE_REQUIRED_CAPABILITIES],
          providerAppId: input.appId,
          // A Feishu bot has one id, its open_id in this tenant.
          botUserId: bot.value.openId,
          providerBotId: bot.value.openId,
          workspaceName: tenant.value.name,
          lastVerifiedAt: at,
          disconnectedAt: null,
          updatedAt: at,
        };
        let install: Install;
        if (priorInstall) {
          [install] = await tx.update(externalAppInstalls).set({
            ...installValues,
            connectionEpoch: priorInstall.connectionEpoch + 1,
            credentialRevision: priorInstall.credentialRevision + 1,
          }).where(eq(externalAppInstalls.id, priorInstall.id)).returning() as [Install];
        } else {
          [install] = await tx.insert(externalAppInstalls).values({
            registrationId: id,
            provider: "feishu",
            authorityType: "tenant",
            providerAuthorityId: tenant.value.tenantKey,
            providerTeamId: null,
            providerEnterpriseId: null,
            createdAt: at,
            ...installValues,
          }).returning() as [Install];
        }
        await tx.insert(externalAppInstallServerGrants).values({
          installId: install.id,
          serverId: input.serverId,
          registrationId: id,
          serverGrantId: grant.id,
          grantEpoch: grant.grantEpoch,
          state: "active",
          authorizedByType: "human",
          authorizedById: input.requestingUserId,
          createdAt: at,
          updatedAt: at,
        }).onConflictDoUpdate({
          target: [externalAppInstallServerGrants.installId, externalAppInstallServerGrants.serverId],
          set: {
            serverGrantId: grant.id,
            grantEpoch: grant.grantEpoch,
            state: "active",
            authorizedByType: "human",
            authorizedById: input.requestingUserId,
            revokedAt: null,
            revokeReason: null,
            updatedAt: at,
          },
        });
        const [lastReceipt] = await tx.select({ revision: externalAppInstallGrantReceipts.receiptRevision })
          .from(externalAppInstallGrantReceipts).where(eq(externalAppInstallGrantReceipts.installId, install.id))
          .orderBy(desc(externalAppInstallGrantReceipts.receiptRevision)).limit(1);
        await tx.insert(externalAppInstallGrantReceipts).values({
          registrationId: id,
          installId: install.id,
          receiptRevision: (lastReceipt?.revision ?? 0) + 1,
          connectionEpoch: install.connectionEpoch,
          scopeRevision: install.scopeRevision,
          credentialRevision: install.credentialRevision,
          providerAppId: input.appId,
          providerAuthorityId: tenant.value.tenantKey,
          botUserId: bot.value.openId,
          providerBotId: bot.value.openId,
          grantedScopes: [...FEISHU_BRIDGE_REQUIRED_CAPABILITIES],
          grantHash: FEISHU_BRIDGE_MANIFEST_HASH,
          observationSource: "token_introspection",
          status: "valid",
          observedAt: at,
          expiresAt: new Date(at.getTime() + GRANT_RECEIPT_TTL_MS),
          createdAt: at,
        });

        // The server's installation of the bridge's (private, server-local) OAuth client.
        const text = await currentTextConfirmation(tx, clientRowId, input.requestingUserId);
        const [client] = await tx.select({ allowedScopes: oauthClients.allowedScopes }).from(oauthClients)
          .where(eq(oauthClients.id, clientRowId)).limit(1);
        await tx.insert(oauthClientInstalls).values({
          serverId: input.serverId,
          clientId: clientRowId,
          installedByUserId: input.requestingUserId,
          status: "active",
          approvedScopes: effectiveAllowedOAuthScopes(client?.allowedScopes ?? []),
          ...text,
          createdAt: at,
          updatedAt: at,
        }).onConflictDoUpdate({
          target: [oauthClientInstalls.serverId, oauthClientInstalls.clientId],
          set: { installedByUserId: input.requestingUserId, installedByAgentId: null, status: "active", updatedAt: at },
        });

        await recordIntegrationAuditEvent({
          serverId: input.serverId,
          clientId: clientRowId,
          eventType: "im_bridge.feishu_credentials_set",
          outcome: "success",
          source: "web",
          actor: { type: "human", id: input.requestingUserId },
          target: { type: "external_app_registration", id },
          metadata: {
            registrationId: id,
            providerAppId: input.appId,
            credentials: sealed.map((entry) => ({ purpose: entry.purpose, revision: entry.revision })),
            reconnected: Boolean(reused),
            connectionEpoch: install.connectionEpoch,
          },
        }, tx);
        return id;
      });
      tokens.invalidate(registrationId);
      return { response: await load(input), notices: [] };
    },

    async replaceCredentials(authority) {
      await requireManager(db, authority);
      const { api, tokens, cipher } = runtime();
      await admitEntry(authority);
      const parsed = feishuBridgeReplaceCredentialsRequestSchema.safeParse(authority.request);
      if (!parsed.success) throw new FeishuBridgeError("invalid_request");
      const input = { serverId: authority.serverId, requestingUserId: authority.requestingUserId, ...parsed.data };
      const replacements: Array<{ purpose: FeishuSecretPurpose; value: string }> = [];
      for (const [purpose, value] of [
        ["feishu_app_secret", input.appSecret],
        ["feishu_encrypt_key", input.encryptKey],
        ["feishu_verification_token", input.verificationToken],
      ] as const) {
        if (value === undefined) continue;
        if (!validFeishuSecretText(value)) throw new FeishuBridgeError("invalid_request");
        replacements.push({ purpose, value });
      }
      if (replacements.length === 0) throw new FeishuBridgeError("invalid_request");
      const registration = await activeRegistration(db, input.serverId);
      if (!registration?.ownerServerId) throw new FeishuBridgeError("not_connected");
      // The connection the person saw, or nothing: never a newer one (a form left open across a reconnect).
      const seenInstall = await currentInstall(db, registration.id);
      if (registration.id !== input.expectedRegistrationId || seenInstall?.connectionEpoch !== input.expectedConnectionEpoch) {
        throw new FeishuBridgeError("state_changed");
      }
      const newAppSecret = replacements.find((entry) => entry.purpose === "feishu_app_secret");
      if (newAppSecret) {
        // A new App Secret is proven before it is stored (1.2).
        const token = await api.requestTenantToken({ appId: registration.providerAppId, appSecret: newAppSecret.value });
        if (token.kind !== "token") {
          const definitive = token.kind === "credentials_invalid"
            || (token.kind === "transient_failure" && /^feishu_\d+$/u.test(token.reasonCode));
          throw new FeishuBridgeError(definitive ? "credentials_invalid" : "provider_unavailable");
        }
      }
      const at = now();
      await db.transaction(async (tx) => {
        await requireManager(tx, input, true);
        const [locked] = await tx.select().from(externalAppRegistrations).where(and(
          eq(externalAppRegistrations.id, input.expectedRegistrationId),
          eq(externalAppRegistrations.ownerServerId, input.serverId),
          eq(externalAppRegistrations.state, "active"),
        )).for("update").limit(1);
        if (!locked) throw new FeishuBridgeError("state_changed");
        // Re-checked after the Feishu call: a disconnect and reconnect meanwhile refuses this replacement.
        const lockedInstall = await currentInstall(tx, registration.id, true);
        if (lockedInstall?.connectionEpoch !== input.expectedConnectionEpoch) throw new FeishuBridgeError("state_changed");
        const rows = await tx.select().from(externalAppRegistrationSecrets)
          .where(eq(externalAppRegistrationSecrets.registrationId, registration.id)).for("update");
        const written: Array<{ purpose: FeishuSecretPurpose; revision: number }> = [];
        for (const replacement of replacements) {
          const row = rows.find((candidate) => candidate.purpose === replacement.purpose);
          if (!row) throw new FeishuBridgeError("state_changed");
          const revision = row.secretRevision + 1;
          const [sealed] = sealAll(cipher, {
            registrationId: registration.id,
            ownerServerId: input.serverId,
            providerAppId: registration.providerAppId,
          }, [{ purpose: replacement.purpose, value: replacement.value, revision }]);
          await tx.update(externalAppRegistrationSecrets).set({
            encryptedSecretRef: sealed!.sealed.encryptedSecretRef,
            envelopeKeyId: sealed!.sealed.envelopeKeyId,
            aadVersion: sealed!.sealed.aadVersion,
            secretRevision: revision,
            revokedAt: null,
            updatedAt: at,
          }).where(and(
            eq(externalAppRegistrationSecrets.id, row.id),
            eq(externalAppRegistrationSecrets.secretRevision, row.secretRevision),
          ));
          written.push({ purpose: replacement.purpose, revision });
          if (replacement.purpose === "feishu_encrypt_key") {
            const [endpoint] = await tx.select().from(externalAppIngressEndpoints)
              .where(eq(externalAppIngressEndpoints.registrationId, registration.id)).for("update").limit(1);
            if (endpoint) {
              await tx.update(externalAppIngressEndpoints).set({
                signingSecretRevision: revision,
                endpointRevision: endpoint.endpointRevision + 1,
                updatedAt: at,
              }).where(eq(externalAppIngressEndpoints.id, endpoint.id));
            }
          }
          if (replacement.purpose === "feishu_app_secret") {
            const install = await currentInstall(tx, registration.id, true);
            if (install) {
              const recovers = install.state === "reauth_required" && install.stateReason === FEISHU_INSTALL_REAUTH_REASON;
              await tx.update(externalAppInstalls).set({
                credentialRevision: install.credentialRevision + 1,
                ...(recovers ? { state: "active" as const, stateReason: null } : {}),
                updatedAt: at,
              }).where(eq(externalAppInstalls.id, install.id));
            }
          }
        }
        if (written.some((entry) => entry.purpose === "feishu_encrypt_key" || entry.purpose === "feishu_verification_token")) {
          // The callback proof belongs to the credentials it was made with (F3, peng #71): a new Encrypt Key or
          // Verification Token waits for a new challenge or signed event (feishuBridgeIngress.ts markVerified).
          await tx.update(externalAppIngressEndpoints).set({ urlVerifiedAt: null, updatedAt: at })
            .where(eq(externalAppIngressEndpoints.registrationId, registration.id));
        }
        await recordIntegrationAuditEvent({
          serverId: input.serverId,
          clientId: registration.oauthClientId,
          eventType: "im_bridge.feishu_credentials_replaced",
          outcome: "success",
          source: "web",
          actor: { type: "human", id: input.requestingUserId },
          target: { type: "external_app_registration", id: registration.id },
          metadata: { registrationId: registration.id, providerAppId: registration.providerAppId, credentials: written },
        }, tx);
      });
      // Other replicas see the new App Secret revision on their next acquire.
      tokens.invalidate(registration.id);
      return { response: await load(input), notices: [] };
    },

    async disconnect(input) {
      await requireManager(db, input);
      if (!UUID_PATTERN.test(input.expectedRegistrationId) || !Number.isSafeInteger(input.expectedConnectionEpoch) || input.expectedConnectionEpoch < 1) {
        throw new FeishuBridgeError("invalid_request");
      }
      const name = await actorName(input.requestingUserId);
      const flags = await noticeFlags(input.serverId);
      const at = now();
      const result = await db.transaction(async (tx) => {
        await requireManager(tx, input, true);
        const registration = await activeRegistration(tx, input.serverId, true);
        if (!registration) throw new FeishuBridgeError("not_connected");
        // The connection the person saw: a new connection starts at epoch 1 again, so its id is compared too.
        if (registration.id !== input.expectedRegistrationId) throw new FeishuBridgeError("state_changed");
        const install = await currentInstall(tx, registration.id, true);
        if (!install || install.connectionEpoch !== input.expectedConnectionEpoch) throw new FeishuBridgeError("state_changed");
        const bindings = await tx.select().from(externalChannelBindings).where(and(
          eq(externalChannelBindings.serverId, input.serverId),
          eq(externalChannelBindings.registrationId, registration.id),
          inArray(externalChannelBindings.state, [...liveBindingStates()]),
        )).for("update");
        const notices: Array<typeof messages.$inferSelect> = [];
        for (const binding of bindings) {
          await tx.update(externalChannelBindings).set({
            state: "revoked",
            stateReason: FEISHU_BINDING_REASON.unbound,
            bindingEpoch: binding.bindingEpoch + 1,
            updatedAt: at,
          }).where(eq(externalChannelBindings.id, binding.id));
          notices.push(await commitPairingNotice(tx, {
            channelId: binding.channelId,
            actorUserId: input.requestingUserId,
            text: feishuPairingNoticeText({ change: "disconnected", actorName: name }),
            ...flags,
            randomId: `feishu-pairing:${binding.id}:${binding.bindingEpoch + 1}`,
          }));
        }
        await tx.update(externalAppInstallServerGrants).set({
          state: "revoked",
          revokedAt: at,
          revokeReason: FEISHU_BINDING_REASON.unbound,
          updatedAt: at,
        }).where(and(
          eq(externalAppInstallServerGrants.installId, install.id),
          eq(externalAppInstallServerGrants.state, "active"),
        ));
        await tx.update(externalAppInstalls).set({
          state: "revoked",
          stateReason: FEISHU_BINDING_REASON.unbound,
          connectionEpoch: install.connectionEpoch + 1,
          disconnectedAt: at,
          updatedAt: at,
        }).where(eq(externalAppInstalls.id, install.id));
        await tx.update(externalAppServerGrants).set({
          state: "revoked",
          revokedAt: at,
          revokeReason: FEISHU_BINDING_REASON.unbound,
          updatedAt: at,
        }).where(and(
          eq(externalAppServerGrants.registrationId, registration.id),
          eq(externalAppServerGrants.state, "active"),
        ));
        await tx.update(externalAppIngressEndpoints).set({ state: "disabled", updatedAt: at })
          .where(eq(externalAppIngressEndpoints.registrationId, registration.id));
        // The callback inbox's queued payloads go now, and replies waiting for a thread root are cancelled
        // (with their shared events), not left to time out onto an App ID that may change hands (F3).
        await endFeishuIngressOnDisconnect(tx, { registrationId: registration.id, at });
        await tx.update(externalAppRegistrations).set({ state: "disabled", updatedAt: at })
          .where(eq(externalAppRegistrations.id, registration.id));
        // Design 1.3: the three secrets are deleted, not kept revoked.
        await tx.delete(externalAppRegistrationSecrets)
          .where(eq(externalAppRegistrationSecrets.registrationId, registration.id));
        await tx.update(oauthClientInstalls).set({ status: "suspended", updatedAt: at }).where(and(
          eq(oauthClientInstalls.serverId, input.serverId),
          eq(oauthClientInstalls.clientId, registration.oauthClientId),
          eq(oauthClientInstalls.status, "active"),
        ));
        await endAppCardExecutorsOfInstallation(tx, { clientId: registration.oauthClientId, serverId: input.serverId });
        await recordIntegrationAuditEvent({
          serverId: input.serverId,
          clientId: registration.oauthClientId,
          eventType: "im_bridge.feishu_disconnected",
          outcome: "success",
          source: "web",
          actor: { type: "human", id: input.requestingUserId },
          target: { type: "external_app_registration", id: registration.id },
          metadata: {
            registrationId: registration.id,
            providerAppId: registration.providerAppId,
            connectionEpoch: install.connectionEpoch,
            bindingsRevoked: bindings.length,
          },
        }, tx);
        return { registrationId: registration.id, notices };
      });
      // This replica forgets the token now; others see the registration disabled on their next acquire.
      dependencies.credentials?.tokens.invalidate(result.registrationId);
      return { response: await load(input), notices: result.notices };
    },

    async outboundNotes(input) {
      await requireManager(db, input);
      const registration = await activeRegistration(db, input.serverId);
      const install = registration ? await currentInstall(db, registration.id) : null;
      // A caller that read one connection is never told about the next one's scopes (the overview's health).
      if (input.expected && (registration?.id !== input.expected.registrationId || install?.connectionEpoch !== input.expected.connectionEpoch)) {
        throw new FeishuBridgeError("state_changed");
      }
      if (!registration || !install || (install.state !== "active" && install.state !== "reauth_required")) {
        return { missingScopes: [], unsentFiles: [] };
      }
      const connection = { registrationId: registration.id, installId: install.id };
      const unsent = await feishuBridgeUnsentFiles(db, connection, new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
      const visible = new Set(await filterChannelIdsVisibleToHuman(
        input.serverId, input.requestingUserId, [...new Set(unsent.map((entry) => entry.raftChannelId))], db,
      ));
      const missingScopes: FeishuBridgeOutboundNotesResponse["missingScopes"] = await feishuBridgeMissingScopes(db, connection, { readScope: input.readScope === true });
      // #82: a refused member list leaves nobody in the group to name or @ from Raft; only a page that asks is told.
      if (input.membersScope === true && install.state === "active"
        && await dependencies.memberNotes?.membersScopeMissing({ ...connection, connectionEpoch: install.connectionEpoch })) {
        missingScopes.push(FEISHU_BRIDGE_MEMBERS_SCOPE);
      }
      return {
        missingScopes,
        unsentFiles: unsent.filter((entry) => visible.has(entry.raftChannelId)).slice(0, 20)
          .map((entry) => ({ ...entry, since: entry.since.toISOString() })),
      };
    },
    async stateGroupMsgApproval(input) {
      await requireManager(db, input);
      if (!UUID_PATTERN.test(input.expectedRegistrationId)) throw new FeishuBridgeError("invalid_request");
      return db.transaction(async (tx) => {
        await requireManager(tx, input, true);
        const registration = await activeRegistration(tx, input.serverId, true);
        if (!registration) throw new FeishuBridgeError("not_connected");
        const install = await currentInstall(tx, registration.id);
        if (!install) throw new FeishuBridgeError("not_connected");
        // Only for the connection the person saw: a replaced or reconnected app is stated for again.
        if (registration.id !== input.expectedRegistrationId || install.connectionEpoch !== input.expectedConnectionEpoch) {
          throw new FeishuBridgeError("state_changed");
        }
        if (install.state === "reauth_required") throw new FeishuBridgeError("reauth_required");
        if (install.state !== "active") throw new FeishuBridgeError("state_changed");
        const row = await recordIntegrationAuditEvent({
          serverId: input.serverId,
          clientId: registration.oauthClientId,
          eventType: "im_bridge.feishu_group_msg_stated",
          outcome: "success",
          source: "web",
          actor: { type: "human", id: input.requestingUserId },
          target: { type: "external_app_registration", id: registration.id },
          metadata: {
            registrationId: registration.id,
            providerAppId: registration.providerAppId,
            connectionEpoch: install.connectionEpoch,
          },
        }, tx);
        return { byUserId: input.requestingUserId, at: row!.createdAt.toISOString() };
      });
    },

    async listChats(input) {
      await requireManager(db, input);
      const { install } = await requireConnection(input.serverId);
      const { api, tokens } = runtime();
      let result = await api.listChats(await tokenFor(install));
      if (!result.ok && result.kind === "token_invalid") {
        tokens.invalidate(install.registrationId);
        result = await api.listChats(await tokenFor(install));
      }
      if (!result.ok) throw new FeishuBridgeError("provider_unavailable");
      const paired = new Set((await db.select({ chatId: externalChannelBindings.providerConversationId })
        .from(externalChannelBindings).where(and(
          eq(externalChannelBindings.installId, install.id),
          inArray(externalChannelBindings.state, [...liveBindingStates()]),
        ))).map((row) => row.chatId));
      return {
        chats: result.value
          .filter((chat) => !chat.external)
          .map((chat) => ({ chatId: chat.chatId, name: chat.name, paired: paired.has(chat.chatId) })),
      };
    },

    async pair(input) {
      const prepared = await controlPlane.preparePair(input);
      const written = await db.transaction(async (tx) => prepared.write(tx));
      return { response: await load(input), ...written };
    },

    async preparePair(input) {
      await requireManager(db, input);
      if (!UUID_PATTERN.test(input.raftChannelId)) throw new FeishuBridgeError("invalid_request");
      const { registration, install } = await requireConnection(input.serverId);
      // The write locks this registration and install at this epoch, so this also holds inside it.
      if (input.expectedConnection && (input.expectedConnection.registrationId !== registration.id
        || input.expectedConnection.connectionEpoch !== install.connectionEpoch)) {
        throw new FeishuBridgeConnectionChangedError();
      }
      const chat = await readChat(install, input.feishuChatId);
      const name = await actorName(input.requestingUserId);
      const flags = await noticeFlags(input.serverId);
      const at = now();
      const bindingId = randomUUID();
      const write = async (tx: DatabaseTransaction) => {
        await requireManager(tx, input, true);
        // The channel row is the "one channel, one IM" lock (1.1 step 4), as the Slack bridge's save takes it.
        await lockBridgeChannels(tx, { serverId: input.serverId, channelIds: [input.raftChannelId], mode: "pair" });
        const [channel] = await tx.select({ id: channels.id }).from(channels).where(and(
          eq(channels.id, input.raftChannelId),
          eq(channels.serverId, input.serverId),
          inArray(channels.type, ["channel", "private"]),
          isNull(channels.archivedAt),
          isNull(channels.deletedAt),
          notAgentLoungeChannel(channels.id),
        )).limit(1);
        if (!channel) throw new FeishuBridgeError("channel_unavailable");
        if (!await canUserAccessChannel(channel.id, input.requestingUserId, asServerId(input.serverId), { executor: tx })) {
          throw new FeishuBridgeError("channel_unavailable");
        }
        const [lockedRegistration] = await tx.select({ id: externalAppRegistrations.id }).from(externalAppRegistrations)
          .where(and(eq(externalAppRegistrations.id, registration.id), eq(externalAppRegistrations.state, "active")))
          .for("share").limit(1);
        const [lockedInstall] = await tx.select().from(externalAppInstalls).where(and(
          eq(externalAppInstalls.id, install.id),
          eq(externalAppInstalls.state, "active"),
          eq(externalAppInstalls.connectionEpoch, install.connectionEpoch),
        )).for("share").limit(1);
        const [installServerGrant] = await tx.select().from(externalAppInstallServerGrants).where(and(
          eq(externalAppInstallServerGrants.installId, install.id),
          eq(externalAppInstallServerGrants.serverId, input.serverId),
          eq(externalAppInstallServerGrants.state, "active"),
        )).limit(1);
        if (!lockedRegistration || !lockedInstall || !installServerGrant) throw new FeishuBridgeConnectionChangedError();
        // The statement the caller checked, for this very connection, under its lock (peng #18680).
        const statementId = input.expectedConnection?.groupMsgStatementEventId;
        if (statementId !== undefined && !await groupMsgStatementHolds(tx, {
          serverId: input.serverId, eventId: statementId, registrationId: registration.id, connectionEpoch: lockedInstall.connectionEpoch,
        })) {
          throw new FeishuBridgeConnectionChangedError();
        }
        // Another provider's pair (channelsBridgedElsewhere), or this connection's own.
        const onChannel = await tx.select({ id: externalChannelBindings.id }).from(externalChannelBindings).where(and(
          eq(externalChannelBindings.serverId, input.serverId),
          eq(externalChannelBindings.channelId, channel.id),
          inArray(externalChannelBindings.state, [...liveBindingStates()]),
        )).limit(1);
        if (onChannel.length > 0) throw new FeishuBridgeError("channel_already_bridged");
        const onChat = await tx.select({ id: externalChannelBindings.id }).from(externalChannelBindings).where(and(
          eq(externalChannelBindings.installId, install.id),
          eq(externalChannelBindings.providerConversationId, chat.chatId),
          inArray(externalChannelBindings.state, [...liveBindingStates()]),
        )).limit(1);
        if (onChat.length > 0) throw new FeishuBridgeError("chat_already_paired");
        await tx.insert(externalChannelBindings).values({
          id: bindingId,
          serverId: input.serverId,
          registrationId: registration.id,
          installId: install.id,
          channelId: channel.id,
          providerConversationId: chat.chatId,
          providerConversationKind: "feishu_group",
          privacyClass: chat.chatType,
          // Saved, not syncing: preflight and enable (F7) turn it on.
          state: "paused",
          stateReason: FEISHU_BINDING_PENDING_REASON,
          grantEpoch: installServerGrant.grantEpoch,
          connectionEpoch: lockedInstall.connectionEpoch,
          bindingEpoch: 1,
          consentedByType: "human",
          consentedById: input.requestingUserId,
          consentedAt: at,
          createdAt: at,
          updatedAt: at,
        });
        return commitPairingNotice(tx, {
          channelId: channel.id,
          actorUserId: input.requestingUserId,
          text: feishuPairingNoticeText({ change: "paired", actorName: name, chatName: chat.name }),
          ...flags,
          randomId: `feishu-pairing:${bindingId}:1`,
        });
      };
      return {
        advisoryLocks: [],
        lock: (tx) => lockFeishuConnection(tx, registration.id, install.id),
        write: async (tx) => {
          const notice = await write(tx).catch((error: unknown) => {
            // Two managers pairing at once: the channel locks differ when the channels differ, and the bindings'
            // unique indexes settle it; the loser gets the same refusal as a sequential second pair.
            const constraint = uniqueViolationConstraint(error);
            if (constraint === "idx_external_channel_binding_target") throw new FeishuBridgeError("chat_already_paired");
            if (constraint === "idx_external_channel_binding_source") throw new FeishuBridgeError("channel_already_bridged");
            throw error;
          });
          return { notices: [notice], binding: { id: bindingId, bindingEpoch: 1 } };
        },
      };
    },

    async unpair(input) {
      return changeBinding(input, "unpaired");
    },

    async prepareUnpair(input) {
      const { binding, write } = await prepareChange(input, "unpaired");
      return {
        advisoryLocks: [],
        lock: (tx) => lockFeishuConnection(tx, binding.registrationId, binding.installId),
        write: async (tx) => ({ notices: [await write(tx)], binding: { id: input.bindingId, bindingEpoch: input.expectedBindingEpoch + 1 } }),
      };
    },

    async pause(input) {
      return changeBinding(input, "paused");
    },

    async resume(input) {
      return changeBinding(input, "resumed");
    },

    async preflight(input) {
      return checkPendingPairs(input, null);
    },

    async enable(input) {
      if (input.groupMsgApprovalConfirmed !== true) throw new FeishuBridgeError("invalid_request");
      if (input.groupMsgStatementEventId !== undefined && !UUID_PATTERN.test(input.groupMsgStatementEventId)) {
        throw new FeishuBridgeError("invalid_request");
      }
      return checkPendingPairs(input, {
        groupMsgApprovalConfirmed: true,
        ...(input.groupMsgStatementEventId ? { groupMsgStatementEventId: input.groupMsgStatementEventId } : {}),
      });
    },
  };

  /**
   * F6b, design 1.1 step 5 (peng, Tenny #74). The connection the person saw, the callback verified with
   * the current Encrypt Key and Token (replacing either clears the proof), a token; then per chosen pair,
   * still waiting at the epoch the person saw: the group internal (F4b's verdict) and the bot in it
   * (`is_in_chat`). Enable writes each passing pair in its own transaction, under the pair's row lock,
   * after rechecking the person's role, their access to the channel and the callback proof; a pair that
   * fails stays waiting and the rest go on. External keeps the pending reason (never an external pause).
   */
  const checkPendingPairs = async (
    input: FeishuBridgeRequestAuthority & FeishuBridgePairCheckRequest,
    enable: { groupMsgApprovalConfirmed: true; groupMsgStatementEventId?: string } | null,
  ): Promise<FeishuBridgePairCheckMutation> => {
    await requireManager(db, input);
    const unique = new Set(input.pairs.map((pair) => pair.bindingId));
    if (unique.size !== input.pairs.length || ![...unique].every((id) => UUID_PATTERN.test(id))) throw new FeishuBridgeError("invalid_request");
    if (enable && !(dependencies.outboundReady?.() ?? false)) throw new FeishuBridgeError("outbound_unavailable");
    const checker = dependencies.pairChecks;
    if (!checker || !dependencies.credentials) throw new FeishuBridgeError("secrets_unavailable");
    const { registration, install } = await requireConnection(input.serverId);
    if (registration.id !== input.expectedRegistrationId || install.connectionEpoch !== input.expectedConnectionEpoch) {
      throw new FeishuBridgeError("state_changed");
    }
    const [endpoint] = await db.select({ urlVerifiedAt: externalAppIngressEndpoints.urlVerifiedAt }).from(externalAppIngressEndpoints)
      .where(and(eq(externalAppIngressEndpoints.registrationId, registration.id), eq(externalAppIngressEndpoints.state, "active"))).limit(1);
    if (!endpoint?.urlVerifiedAt) throw new FeishuBridgeError("callback_unverified");
    const admission = await admitPairCheck({ serverId: input.serverId });
    if (!admission.admitted) {
      if (admission.reason === "rate_limited") throw new FeishuBridgeError("pair_check_rate_limited", admission.retryAfterSeconds);
      throw new FeishuBridgeError("limiter_unavailable");
    }
    // The token check: a refused App Secret marks the install and answers reauth_required.
    await tokenFor(install);
    const name = enable ? await actorName(input.requestingUserId) : "";
    const flags = enable ? await noticeFlags(input.serverId) : null;
    const notices: FeishuBridgeMutation["notices"] = [];
    const results: FeishuBridgePairCheckMutation["results"] = [];
    // One deadline for the whole request, so a long batch answers with its results instead of outliving
    // the client (each pair also keeps the member sync's own deadline).
    const overall = AbortSignal.timeout(FEISHU_PAIR_CHECK_REQUEST_MS);
    for (const pair of input.pairs) {
      const committed: {
        notice: (typeof messages.$inferSelect) | null;
        refused: FeishuBridgePairCheckResult | null;
      } = { notice: null, refused: null };
      // Outbound stopped during this request: the pairs not reached yet wait (peng #74); the ones enabled keep it.
      if (enable && !(dependencies.outboundReady?.() ?? false)) {
        results.push({ bindingId: pair.bindingId, result: "outbound_unavailable" });
        continue;
      }
      let outcome: FeishuPendingPairCheck;
      try {
        outcome = await checker.checkPendingPair(
          { bindingId: pair.bindingId, expectedBindingEpoch: pair.expectedBindingEpoch, serverId: input.serverId },
          enable && flags ? { signal: overall, write: {
            // In pair's lock order: the person's membership row (FOR UPDATE), then the channel row, then (in
            // the member sync) the registration, install and binding.
            before: async (tx, target) => {
              const role = await serverRole(tx, input, true);
              if (role !== "owner" && role !== "admin") {
                committed.refused = "state_changed";
                return false;
              }
              // Outbound checked again right before writing: it may have stopped while Feishu was read.
              if (!(dependencies.outboundReady?.() ?? false)) {
                committed.refused = "outbound_unavailable";
                return false;
              }
              // The channel still qualifies for a pair (as pair checks it): not archived or deleted, a public or
              // private channel, and the person still opens it.
              await lockBridgeChannels(tx, { serverId: input.serverId, channelIds: [target.channelId], mode: "pair" });
              const [channel] = await tx.select({ id: channels.id }).from(channels).where(and(
                eq(channels.id, target.channelId),
                eq(channels.serverId, input.serverId),
                inArray(channels.type, ["channel", "private"]),
                isNull(channels.archivedAt),
                isNull(channels.deletedAt),
                notAgentLoungeChannel(channels.id),
              )).limit(1);
              if (!channel || !await canUserAccessChannel(channel.id, input.requestingUserId, asServerId(input.serverId), { executor: tx })) {
                committed.refused = "channel_unavailable";
                return false;
              }
              return true;
            },
            write: async (tx, binding, chat) => {
              // The callback is still proven with the current credentials; the binding is still this connection's.
              const [endpointNow] = await tx.select({ id: externalAppIngressEndpoints.id }).from(externalAppIngressEndpoints).where(and(
                eq(externalAppIngressEndpoints.registrationId, registration.id),
                eq(externalAppIngressEndpoints.state, "active"),
                sql`${externalAppIngressEndpoints.urlVerifiedAt} IS NOT NULL`,
              )).for("share").limit(1);
              if (!endpointNow
                || binding.registrationId !== registration.id || binding.installId !== install.id
                || binding.connectionEpoch !== install.connectionEpoch) {
                committed.refused = "state_changed";
                return false;
              }
              // The connection's group_msg statement it enables with (channel settings' link, #87; Tenny), read
              // here, with the install locked at the binding's connection epoch: a statement made for an earlier
              // connection (a reconnect since it was read) enables nothing, and the pair keeps waiting.
              if (enable.groupMsgStatementEventId
                && !await groupMsgStatementHolds(tx, {
                  serverId: input.serverId,
                  eventId: enable.groupMsgStatementEventId,
                  registrationId: registration.id,
                  connectionEpoch: binding.connectionEpoch,
                })) {
                committed.refused = "state_changed";
                return false;
              }
              const at = now();
              const nextEpoch = binding.bindingEpoch + 1;
              await tx.update(externalChannelBindings).set({
                state: "active",
                stateReason: null,
                privacyClass: chat.chatType,
                bindingEpoch: nextEpoch,
                updatedAt: at,
              }).where(eq(externalChannelBindings.id, binding.id));
              committed.notice = await commitPairingNotice(tx, {
                channelId: binding.channelId,
                actorUserId: input.requestingUserId,
                text: feishuPairingNoticeText({ change: "enabled", actorName: name, chatName: chat.name }),
                ...flags,
                randomId: `feishu-pairing:${binding.id}:${nextEpoch}`,
              });
              await recordIntegrationAuditEvent({
                serverId: input.serverId,
                clientId: registration.oauthClientId,
                eventType: "im_bridge.feishu_pair_enabled",
                outcome: "success",
                source: "web",
                actor: { type: "human", id: input.requestingUserId },
                target: { type: "external_channel_binding", id: binding.id },
                metadata: {
                  registrationId: registration.id,
                  providerAppId: registration.providerAppId,
                  bindingId: binding.id,
                  channelId: binding.channelId,
                  bindingEpoch: nextEpoch,
                  groupMsgApprovalConfirmed: enable.groupMsgApprovalConfirmed,
                  ...(enable.groupMsgStatementEventId ? { groupMsgStatementEventId: enable.groupMsgStatementEventId } : {}),
                },
              }, tx);
              return true;
            },
          } } : { signal: overall },
        );
      } catch (error) {
        // One pair's failure (a database error, say) is that pair's answer; the others keep theirs, and
        // the notices of pairs already committed are still broadcast.
        console.error("[feishu-bridge] pair check failed", { name: error instanceof Error ? error.name : "unknown" });
        outcome = { kind: "unverified" };
      }
      if (outcome.kind === "enabled" && committed.notice) notices.push(committed.notice);
      results.push({ bindingId: pair.bindingId, result: committed.refused ?? pairCheckResult(outcome) });
    }
    return { response: await load(input), notices, results };
  };

  /** Unpair (any live state), pause (from active) or resume (from paused, after re-reading the group). */
  const changeBinding = async (
    input: FeishuBridgeRequestAuthority & { bindingId: string; expectedBindingEpoch: number },
    change: "unpaired" | "paused" | "resumed",
  ): Promise<FeishuBridgeMutation> => {
    const { write } = await prepareChange(input, change);
    const notice = await db.transaction(async (tx) => write(tx));
    // Locked at the epoch the caller named, then moved on by one.
    return { response: await load(input), notices: [notice], binding: { id: input.bindingId, bindingEpoch: input.expectedBindingEpoch + 1 } };
  };

  /** A binding's change with its reads done (Feishu's, to resume): the write, locked at the epoch named. */
  const prepareChange = async (
    input: FeishuBridgeRequestAuthority & { bindingId: string; expectedBindingEpoch: number },
    change: "unpaired" | "paused" | "resumed",
  ) => {
    await requireManager(db, input);
    if (!UUID_PATTERN.test(input.bindingId) || !Number.isSafeInteger(input.expectedBindingEpoch) || input.expectedBindingEpoch < 1) {
      throw new FeishuBridgeError("invalid_request");
    }
    const binding = await feishuBinding(db, input.serverId, input.bindingId);
    if (!binding || binding.bindingEpoch !== input.expectedBindingEpoch) throw new FeishuBridgeError("state_changed");
    let chat: FeishuChatDetail | null = null;
    if (change === "resumed") {
      if (binding.state !== "paused") throw new FeishuBridgeError("state_changed");
      const { registration, install } = await requireConnection(input.serverId);
      if (binding.registrationId !== registration.id || binding.installId !== install.id || binding.connectionEpoch !== install.connectionEpoch) {
        throw new FeishuBridgeError("state_changed");
      }
      // A pair waiting for preflight is enabled by F7's preflight, never resumed here.
      if (binding.stateReason === FEISHU_BINDING_PENDING_REASON) throw new FeishuBridgeError("state_changed");
      // The same group, the bot still in it, still tenant-internal (5.7: recheck before resuming).
      chat = await readChat(install, binding.providerConversationId);
      // Design 5.7: the bot still in the group before resuming. A group's details can be readable from
      // outside it, so its membership is asked on its own; only an explicit true resumes (peng #74).
      const { api, tokens } = runtime();
      let member = await api.isBotInChat(await tokenFor(install), binding.providerConversationId);
      if (!member.ok && member.kind === "token_invalid") {
        tokens.invalidate(install.registrationId);
        member = await api.isBotInChat(await tokenFor(install), binding.providerConversationId);
      }
      if (!member.ok) throw new FeishuBridgeError("membership_unverified");
      if (!member.value) throw new FeishuBridgeError("bot_not_in_chat");
    }
    const name = await actorName(input.requestingUserId);
    const flags = await noticeFlags(input.serverId);
    const at = now();
    const write = async (tx: DatabaseTransaction) => {
      await requireManager(tx, input, true);
      const [locked] = await tx.select().from(externalChannelBindings).where(and(
        eq(externalChannelBindings.id, binding.id),
        eq(externalChannelBindings.serverId, input.serverId),
        eq(externalChannelBindings.bindingEpoch, input.expectedBindingEpoch),
      )).for("update").limit(1);
      const allowed = change === "unpaired"
        ? (liveBindingStates() as readonly string[]).includes(locked?.state ?? "")
        : change === "paused"
          ? locked?.state === "active"
          : locked?.state === "paused" && locked.stateReason !== FEISHU_BINDING_PENDING_REASON;
      if (!locked || !allowed) throw new FeishuBridgeError("state_changed");
      if (change === "resumed") {
        // The person resuming still opens the channel (as when pairing).
        if (!await canUserAccessChannel(locked.channelId, input.requestingUserId, asServerId(input.serverId), { executor: tx })) {
          throw new FeishuBridgeError("channel_unavailable");
        }
        const [install] = await tx.select({ id: externalAppInstalls.id }).from(externalAppInstalls).where(and(
          eq(externalAppInstalls.id, locked.installId),
          eq(externalAppInstalls.state, "active"),
          eq(externalAppInstalls.connectionEpoch, locked.connectionEpoch),
        )).for("share").limit(1);
        if (!install) throw new FeishuBridgeError("state_changed");
      }
      const nextEpoch = locked.bindingEpoch + 1;
      await tx.update(externalChannelBindings).set({
        ...(change === "unpaired"
          ? { state: "revoked" as const, stateReason: FEISHU_BINDING_REASON.removed }
          : change === "paused"
            ? { state: "paused" as const, stateReason: FEISHU_BINDING_REASON.managerPaused }
            : { state: "active" as const, stateReason: null, privacyClass: chat!.chatType }),
        bindingEpoch: nextEpoch,
        updatedAt: at,
      }).where(eq(externalChannelBindings.id, locked.id));
      return commitPairingNotice(tx, {
        channelId: locked.channelId,
        actorUserId: input.requestingUserId,
        text: feishuPairingNoticeText({ change, actorName: name, chatName: chat?.name ?? null }),
        ...flags,
        randomId: `feishu-pairing:${locked.id}:${nextEpoch}`,
      });
    };
    return { binding, write };
  };

  return controlPlane;
}

/** Preflight's or enable's whole request (pairs are checked one after another, each within its own deadline too). */
export const FEISHU_PAIR_CHECK_REQUEST_MS = 60_000;

/** A pending pair's check as the person reads it; a failure to check for sure is `unverified` (try again). */
function pairCheckResult(outcome: FeishuPendingPairCheck): FeishuBridgePairCheckResult {
  switch (outcome.kind) {
    case "passed":
      return "passed";
    case "enabled":
      return "enabled";
    case "external":
      return "external";
    case "bot_not_in_chat":
      return "bot_not_in_chat";
    case "pair_changed":
    case "launch_disabled":
      return "state_changed";
    case "unverified":
    case "busy":
    case "token_unavailable":
      return "unverified";
  }
}

/**
 * A connection's registration, then its install, FOR SHARE: the order pair and enable take them, before any binding
 * row (disconnect takes them FOR UPDATE, then the bindings). A replace takes them before the old binding (peng #18680).
 */
async function lockFeishuConnection(tx: DatabaseTransaction, registrationId: string, installId: string): Promise<void> {
  await tx.select({ id: externalAppRegistrations.id }).from(externalAppRegistrations)
    .where(eq(externalAppRegistrations.id, registrationId)).for("share").limit(1);
  await tx.select({ id: externalAppInstalls.id }).from(externalAppInstalls)
    .where(eq(externalAppInstalls.id, installId)).for("share").limit(1);
}

/** A live binding of one of this server's Feishu registrations. */
async function feishuBinding(executor: Executor, serverId: string, bindingId: string): Promise<Binding | null> {
  const [row] = await executor.select({ binding: externalChannelBindings }).from(externalChannelBindings)
    .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalChannelBindings.registrationId))
    .where(and(
      eq(externalChannelBindings.id, bindingId),
      eq(externalChannelBindings.serverId, serverId),
      eq(externalAppRegistrations.provider, "feishu"),
      eq(externalAppRegistrations.ownerServerId, serverId),
      notInArray(externalChannelBindings.state, ["revoked"]),
    )).limit(1);
  return row?.binding ?? null;
}

function isUniqueViolation(error: unknown): boolean {
  return uniqueViolationConstraint(error) !== null;
}

/** The constraint a unique violation (23505) names, "" when it names none; null for any other error. */
function uniqueViolationConstraint(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const record = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (record.code === "23505") return typeof record.constraint === "string" ? record.constraint : "";
    current = record.cause;
  }
  return null;
}
