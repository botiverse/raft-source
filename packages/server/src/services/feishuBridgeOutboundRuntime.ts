/**
 * The Feishu bridge's outbound runtime (design "飞书 bridge MVP" 5; F5a,
 * #botiverse-raft-IM-bridge:#73): a Raft message in a paired channel is sent
 * to its Feishu group through the shared delivery outbox and worker (#17722).
 *
 * - Admission (5.1): the resolver admits a message only for an active Feishu
 *   pair of an active registration and install (same connection epoch), whose
 *   server has `feishu_bridge_v0` on and owns the channel. A paused pair admits
 *   nothing; its queued messages wait as authority blocks (24 hours, then
 *   quarantine: the shared worker's rules, 5.7).
 * - Each tick (once a second) takes one head per pair queue with work; heads
 *   only a person can move (dead, quarantined, or marked for review, without
 *   an operator decision) are left alone.
 * - An unknown outcome (5.6) is resent only as its last recorded shape (same
 *   uuid, target, endpoint and rebuilt body), automatically only with
 *   `feishu_bridge_auto_reconcile_v0` on, within 50 minutes and once;
 *   otherwise it is marked for review and a person retries or skips it.
 * - The current runtime is re-read before every send: a pair paused, unpaired,
 *   reinstalled or switched off stops the next send at once (5.7).
 * - The credential is the process's tenant token (3.2): the registration and
 *   its App Secret row are re-read on every acquire. Feishu refusing the App
 *   Secret marks the install `reauth_required` (3.3).
 * - Preparation renders the request from the frozen snapshot (5.3). Only the
 *   frozen members still addressable in this pair and generation (this
 *   registration's rows) become `<at>`; the list is confirmed again in the
 *   attempt-start transaction, where the request record is written (5.4).
 * - Dispatch sends with Feishu's uuid; a 230071 / 230011 / 230019 answer moves
 *   to the fallback shape with a new uuid, recorded (and committed) before it
 *   is sent. 230002 / 232009 pause the pair of this generation (4.4's notices).
 * - Accepted (5.4): a top-level message's link is accepted in the worker's
 *   transaction, and the Feishu replies waiting for it as their root are
 *   settled there (F4's thread-root waits).
 * - ② files (#botiverse-raft-IM-bridge:#81; feishuBridgeOutboundAttachments): before the attempt starts, each
 *   frozen file Feishu can take is read from storage (size and digest checked) and uploaded (private); the
 *   attempt's record lists every file (key, uuid, or why it is not sent) and the body's notice line counts the
 *   files not sent. After the body is accepted, one image / file message per sent file goes to the same place as
 *   the body, each with its own uuid, and its message id is written into the record. A resend sends the body and
 *   the file messages not yet known as created, with the same uuids. A missing `im:resource` scope leaves the
 *   files in the notice line and shows the owner "missing scope" (feishuBridgeMissingScopes), never a failure.
 * - No Feishu request is made inside a database transaction. Log lines carry
 *   reason codes and row ids only: never a body, a name, an id from Feishu,
 *   a token or a secret.
 */
import { createHash, randomUUID } from "node:crypto";

import {
  clearClockTimeout,
  currentDate,
  setClockTimeout,
  SLACK_BRIDGE_MAX_AUTOMATIC_PROVIDER_ATTEMPTS_AFTER_AMBIGUITY,
  SLACK_BRIDGE_MAX_FAILURE_ATTEMPTS,
} from "@botiverse/raft-shared";
import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import { getDb, type Database, type DatabaseExecutor } from "../db/index";
import {
  agents,
  attachmentObjects,
  attachments as attachmentRows,
  channelAgents,
  channelHumans,
  channels,
  externalActorProjections,
  externalAddressabilityProjections,
  externalAppInstalls,
  externalAppRegistrations,
  externalChannelBindings,
  externalDeliveryAttempts,
  externalDeliveryOperatorDecisions,
  externalDeliveryPartitions,
  externalMentionFacts,
  externalMessageLinks,
  externalOutboundDeliveries,
  serverMembers,
  messages,
} from "../db/schema";
import {
  evaluateFeatureFlag,
  FEISHU_BRIDGE_AUTO_RECONCILE_FEATURE_FLAG_KEY,
  FEISHU_BRIDGE_FEATURE_FLAG_KEY,
} from "./featureFlagService";
import { resolveExternalConversationTarget } from "./externalConversationTargetService";
import {
  installOrdinaryMessageOutboundRuntime,
  mintSlackBridgeReconciliationMarker,
  type ExternalOutboundRenderSnapshot,
  type OrdinaryMessageOutboundAuthorizationResolver,
  type ProviderNeutralOutboundBindingAuthority,
} from "./externalDeliveryOutboxService";
import {
  frozenMentionFactMatches,
  frozenRenderAuthorityIsCurrent,
  processExternalDeliveryPartitionHead,
  type ActiveExternalDeliveryRuntime,
  type ExternalDeliveryProviderResult,
  type ExternalDeliveryWorkerDependencies,
} from "./externalDeliveryWorkerService";
import { resolveExternalThreadReceipt } from "./externalMessageReceiptScope";
import type { ExternalProviderAttemptIdentity, ExternalProviderPreparation } from "./externalProviderPreparation";
import {
  commitFeishuLifecycleNotice,
  feishuPairStateNoticeFlags,
  markFeishuInstallReauthRequired,
} from "./feishuBridgeControlPlane";
import { FEISHU_BRIDGE_RENDER_SNAPSHOT_SCHEMA, type FeishuBridgeRenderSnapshot } from "./feishuBridgeFrozenSnapshot";
import { FEISHU_BOT_REMOVED_NOTICE, FEISHU_CHAT_DISBANDED_NOTICE } from "./feishuBridgeInboundWorker";
import { feishuMentionableMembers } from "./feishuBridgeMentionFacts";
import { validFeishuOpaqueId, type FeishuOpenApi } from "./feishuBridgeOpenApi";
import {
  feishuRecordedShape,
  feishuSentAttachmentCount,
  feishuSendBody,
  feishuSendPath,
  parseFeishuProviderRequestRecord,
  renderFeishuSendRequest,
  FEISHU_PROVIDER_REQUEST_SCHEMA,
  type FeishuProviderRequestRecord,
  type FeishuRecordedBody,
  type FeishuRecordedShape,
  type FeishuRecordedUpload,
  type FeishuSendRequest,
} from "./feishuBridgeOutboundRequest";
import {
  classifyFeishuSendAttempt,
  feishuRateLimitRetryAfterMs,
  FEISHU_TRANSIENT_BASE_DELAY_MS,
  type FeishuBindingPauseReason,
  type FeishuSendFallback,
  type FeishuSendOutcome,
  type FeishuSendShape,
} from "./feishuBridgeSendOutcome";
import type { FeishuTenantTokenCache } from "./feishuBridgeTenantToken";
import {
  FEISHU_FILE_GAVE_UP,
  FEISHU_FILE_UNKNOWN,
  FEISHU_FILE_UNKNOWN_AGAIN,
  feishuAttachmentContent,
  feishuAttachmentPending,
  feishuAttachmentUuid,
  feishuFileType,
  feishuFileUnknownMarker,
  feishuFileUnknownSince,
  feishuUploadFileName,
  planFeishuAttachment,
  type FeishuBridgeFrozenAttachment,
  type FeishuRecordedAttachment,
} from "./feishuBridgeOutboundAttachments";
import { getStorage, isStorageNotFoundError, type StorageBackend } from "./storageService";
import { findFeishuThreadRootWaiters, settleFeishuThreadRootWait } from "./feishuBridgeThreadRootWaits";

const DEFAULT_WORKER_INTERVAL_MS = 1_000;
/** Pair queues looked at per tick (each sends at most one message per tick). */
const HEADS_PER_TICK = 500;
/** 5.5: per process and registration, below Feishu's 50 requests a second per app and tenant. */
export const FEISHU_SENDS_PER_SECOND = 40;
/** A head whose root receipt is not there yet is looked at again after this. */
const ROOT_PENDING_RETRY_MS = 30_000;
/** ②: a preparation that could not read or upload a file waits at least this long, doubling per try (in this process). */
const ATTACHMENT_PREPARE_RETRY_MS = 30_000;
/** ②: and at most this long between tries. */
const ATTACHMENT_PREPARE_MAX_WAIT_MS = 2 * 60_000;
/**
 * ②: a file that still cannot be read or uploaded this long after the first failed try stays in the notice line
 * (`upload_unavailable`) and the body goes: the pair's queue never waits on one file for longer.
 */
const ATTACHMENT_PREPARE_BUDGET_MS = 5 * 60_000;
/**
 * ②: one preparation spends at most about this long on files before it hands the tick back (the keys it uploaded
 * kept), so a message with large files never holds the other pairs of this process for long (Tenny #17986).
 */
const ATTACHMENT_PREPARE_SLICE_MS = 30_000;
/** ②: deliveries whose waiting preparation this process remembers at most (oldest forgotten first). */
const ATTACHMENT_PREPARE_STATES_MAX = 500;
/** ②: the dispatch lease is held this long past each file step (the shared worker's own lease is 60 s). */
const ATTACHMENT_LEASE_HOLD_MS = 60_000;
/**
 * ②: file messages still to go after the body are followed up for at most this long after the body was sent, or
 * this many follow-up attempts, whichever comes first; then the ones that never went are given up (`gave_up:`), the
 * delivery is accepted as its body and the pair's next messages go (Tenny #17986).
 */
const FILE_FOLLOW_UP_BUDGET_MS = 30 * 60_000;
const FILE_FOLLOW_UP_ATTEMPTS = 6;
/** ②: one file message is tried at most this many times in an attempt (rate limit, no answer, not sent). */
const ATTACHMENT_SEND_TRIES = 3;
/** ②: a rate-limit wait longer than this ends the file's tries in this attempt. */
const ATTACHMENT_MAX_INLINE_WAIT_MS = 10_000;
/**
 * Source text admitted at most: above anything Raft's send accepts (32,000 UTF-16 units, at most 96,000 UTF-8
 * bytes), so every message Raft takes reaches F1's post / text / truncation rules (peng #73).
 */
const MAX_SOURCE_TEXT_BYTES = 128_000;
/** 5.6: an automatic resend of the same uuid only this long after the shape's first possible send (Feishu keeps 1 h). */
export const FEISHU_RECONCILE_WINDOW_MS = 50 * 60_000;
/**
 * A delivery only a person can move on (5.6): written into its state reason, so the tick leaves it alone until an
 * operator decision exists. The reason after the colon says why.
 */
export const FEISHU_PENDING_REVIEW = "feishu_pending_review";
const pendingReview = (why: string) => `${FEISHU_PENDING_REVIEW}:${why}`;

type Notice = typeof messages.$inferSelect;

/**
 * ②: a file preparation that is waiting, kept as the head's state reason (the shared worker writes a preparation's
 * reason back to the row and hands it to the next claim), so every replica keeps it (peng #17986): when an upload may
 * be tried again (Feishu's rate-limit reset, else 30 s doubling up to 2 min), and when the body goes anyway with the
 * files still failing in the notice line (5 minutes after the first failure).
 */
export interface FeishuAttachmentWait {
  bodyDeadline: number;
  uploadNotBefore: number;
  failures: number;
  why: string;
}
const ATTACHMENT_WAIT_PREFIX = "feishu_attachment_wait";

export function formatFeishuAttachmentWait(wait: FeishuAttachmentWait): string {
  return `${ATTACHMENT_WAIT_PREFIX}:${wait.bodyDeadline}:${wait.uploadNotBefore}:${wait.failures}:${wait.why}`.slice(0, 160);
}

export function parseFeishuAttachmentWait(reason: string | null | undefined): FeishuAttachmentWait | null {
  const match = reason ? /^feishu_attachment_wait:(\d{1,15}):(\d{1,15}):(\d{1,4}):([a-z0-9_]{1,80})$/u.exec(reason) : null;
  if (!match) return null;
  return { bodyDeadline: Number(match[1]), uploadNotBefore: Number(match[2]), failures: Number(match[3]), why: match[4]! };
}

export interface FeishuBridgeOutboundRuntimeOptions {
  db?: Database;
  api: FeishuOpenApi;
  tokens: FeishuTenantTokenCache;
  /** The process's reconciliation-marker key (the outbox requires a marker per delivery; Feishu never sends it). */
  reconciliationKey: Uint8Array | string;
  now?: () => Date;
  workerIntervalMs?: number;
  sendsPerSecond?: number;
  log?: (line: string) => void;
  onNotices?: (notices: readonly Notice[]) => Promise<void> | void;
  onError?: (error: unknown) => void;
  /** ②: where frozen files are read from (default: the process's storage). */
  storage?: StorageBackend | null;
  /** Tests: a short wait instead of Feishu's rate-limit wait between file message retries. */
  attachmentRetryWaitMs?: (retryAfterMs: number) => number;
  /** Tests: the shared worker. */
  runWorkerOnce?: typeof processExternalDeliveryPartitionHead;
  /** Tests: the lease owner. */
  workerLeaseOwner?: string;
  /** Tests: no timer; the test calls runOnce. */
  manualTicks?: boolean;
  /** Tests: pair queues looked at per tick. */
  headsPerTick?: number;
  /** Tests: runs after a send is prepared, before its attempt starts (outside any transaction). */
  afterPrepareForTests?: (deliveryId: string) => Promise<void>;
  /** Tests only: called as a resend starts its checks (a replica that stalls before it refuses a person's retry). */
  beforeResendChecksForTests?: (deliveryId: string) => Promise<void>;
}

export interface FeishuBridgeOutboundRuntime {
  start(): void;
  /** Stop background polling ticks while keeping HTTP outbound admission installed until stop() (#proj-deploy:#71). */
  stopWorkers(): Promise<void>;
  stop(): Promise<void>;
  /** One tick (tests and the timer). */
  runOnce(): Promise<void>;
  /** True while started and not stopped: its admission runtime is installed (F6's enable waits for it). */
  isReady(): boolean;
}

interface FeishuCredentialHandle {
  registrationId: string;
  token: string;
  appSecretRevision: number;
}

function isFeishuSnapshot(snapshot: ExternalOutboundRenderSnapshot): snapshot is FeishuBridgeRenderSnapshot {
  return snapshot.schema === FEISHU_BRIDGE_RENDER_SNAPSHOT_SCHEMA;
}

function runtimeRevision(input: { registrationId: string; connectionEpoch: number; bindingEpoch: number }): string {
  return `feishu-runtime:v1:${input.registrationId}:${input.connectionEpoch}:${input.bindingEpoch}`;
}

/** The shared worker's result for one classified Feishu answer. */
function workerResult(outcome: FeishuSendOutcome): ExternalDeliveryProviderResult {
  switch (outcome.kind) {
    case "accepted":
      return { kind: "accepted", providerMessageId: outcome.providerMessageId, providerThreadId: outcome.providerThreadId };
    case "rate_limited":
      return { kind: "rate_limited", retryAfterMs: outcome.retryAfterMs };
    case "transient_failure":
      return { kind: "transient_failure", reasonCode: outcome.reasonCode, baseDelayMs: outcome.baseDelayMs };
    case "token_invalid":
      return { kind: "transient_failure", reasonCode: outcome.reasonCode, baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS };
    case "fallback":
      // A fallback already taken was refused again: the classifier answers deterministic_failure then.
      return { kind: "deterministic_failure", reasonCode: outcome.reasonCode };
    case "deterministic_failure":
      return { kind: "deterministic_failure", reasonCode: outcome.reasonCode };
    case "outcome_unknown":
      return { kind: "outcome_unknown", reasonCode: outcome.reasonCode };
  }
}

/** A token bucket per registration, in this process (5.5): replicas add up, so 429 handling stays. */
function createSendLimiter(perSecond: number, nowMs: () => number) {
  const buckets = new Map<string, { tokens: number; atMs: number }>();
  return async (registrationId: string): Promise<void> => {
    for (;;) {
      const at = nowMs();
      const bucket = buckets.get(registrationId) ?? { tokens: perSecond, atMs: at };
      bucket.tokens = Math.min(perSecond, bucket.tokens + ((at - bucket.atMs) / 1000) * perSecond);
      bucket.atMs = at;
      buckets.set(registrationId, bucket);
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.ceil(((1 - bucket.tokens) / perSecond) * 1000)));
    }
  };
}

const feishuLaunchEnabled = async (executor: DatabaseExecutor, serverId: string) =>
  (await evaluateFeatureFlag({ key: FEISHU_BRIDGE_FEATURE_FLAG_KEY, serverId }, executor as Database)).enabled;

/** Active Feishu pairs (binding, registration, install) on these channels, as a pair is current for sending. */
const activeFeishuPairRows = (executor: DatabaseExecutor, channelIds: readonly string[], where: { registrationId?: string; providerConversationId?: string; tenantKey?: string } = {}) =>
  executor.select({
    binding: externalChannelBindings,
    registration: externalAppRegistrations,
    install: externalAppInstalls,
  }).from(externalChannelBindings)
    .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalChannelBindings.registrationId))
    .innerJoin(externalAppInstalls, eq(externalAppInstalls.id, externalChannelBindings.installId))
    .where(and(
      inArray(externalChannelBindings.channelId, [...channelIds]),
      eq(externalChannelBindings.state, "active"),
      eq(externalChannelBindings.providerConversationKind, "feishu_group"),
      eq(externalAppRegistrations.provider, "feishu"),
      eq(externalAppRegistrations.state, "active"),
      eq(externalAppInstalls.state, "active"),
      eq(externalAppInstalls.connectionEpoch, externalChannelBindings.connectionEpoch),
      where.registrationId ? eq(externalChannelBindings.registrationId, where.registrationId) : undefined,
      where.providerConversationId ? eq(externalChannelBindings.providerConversationId, where.providerConversationId) : undefined,
      where.tenantKey ? eq(externalAppInstalls.providerAuthorityId, where.tenantKey) : undefined,
    ));

/** The current active Feishu pair on `channelId` (with its registration and install), or null. */
const activeFeishuPair = async (executor: DatabaseExecutor, where: { channelId: string; registrationId?: string; providerConversationId?: string; tenantKey?: string }) => {
  const rows = await activeFeishuPairRows(executor, [where.channelId], where).limit(2);
  if (rows.length !== 1) return null;
  const row = rows[0]!;
  if (!row.install.providerAuthorityId || !(await feishuLaunchEnabled(executor, row.binding.serverId))) return null;
  return row;
};

/**
 * The current pair a queued Feishu delivery may be sent through: the same binding row and connection as when it was
 * queued (resumed or not), active, with its registration and install active and `feishu_bridge_v0` on; null if none
 * (peng #73). The delivery runtime's own judgment, also read by the admin view (feishuBridgeDeliveryAdmin.ts).
 */
export async function currentFeishuPairForDelivery(executor: DatabaseExecutor, frozen: ProviderNeutralOutboundBindingAuthority) {
  const pair = await activeFeishuPair(executor, {
    channelId: frozen.raftChannelId,
    registrationId: frozen.appRegistrationId,
    providerConversationId: frozen.providerConversationId,
    tenantKey: frozen.providerAuthorityId,
  });
  if (!pair || pair.binding.id !== frozen.bindingId || pair.binding.connectionEpoch !== frozen.connectionEpoch) return null;
  return pair;
}

/**
 * Whether the worker would send this queued Feishu delivery now: the current pair above and the send's own authority
 * (frozenRenderAuthorityIsCurrent: channel, sender). The one judgment the admin view and its decisions use (Tenny #73).
 */
export async function feishuDeliverySendableNow(executor: DatabaseExecutor, snapshot: FeishuBridgeRenderSnapshot, at: Date): Promise<boolean> {
  if (!(await currentFeishuPairForDelivery(executor, snapshot.bindingAuthority))) return false;
  return (await frozenRenderAuthorityIsCurrent(executor, snapshot, at)) === true;
}

/**
 * feishuDeliverySendableNow for many queued deliveries at once, in a fixed set of queries whatever their number (the
 * member-visible channel summary, read on every channel list; peng #17858): the same pair rows (activeFeishuPairRows,
 * one exact match, its connection, the launch flag once per server), then the send's own authority as
 * frozenRenderAuthorityIsCurrent checks it for Feishu: the channel not deleted or archived; a user sender a member of
 * its server (and of a private channel), an agent sender still in the channel; the frozen mention facts unchanged
 * (frozenMentionFactMatches; Feishu decides addressability at render). Held to the single check's answers by test.
 */
export async function feishuDeliveriesSendableNow(executor: DatabaseExecutor, snapshots: readonly FeishuBridgeRenderSnapshot[]): Promise<boolean[]> {
  if (snapshots.length === 0) return [];
  const unique = <T,>(values: T[]) => [...new Set(values)];
  const channelIds = unique(snapshots.map((snapshot) => snapshot.bindingAuthority.raftChannelId));
  const pairRows = await activeFeishuPairRows(executor, channelIds);
  const launched = new Map<string, boolean>();
  for (const serverId of unique(pairRows.map((row) => row.binding.serverId))) launched.set(serverId, await feishuLaunchEnabled(executor, serverId));
  const liveChannels = new Map((await executor.select({ id: channels.id, serverId: channels.serverId, type: channels.type }).from(channels)
    .where(and(inArray(channels.id, channelIds), isNull(channels.deletedAt), isNull(channels.archivedAt)))).map((row) => [row.id, row]));
  const userIds = unique(snapshots.filter((snapshot) => snapshot.senderType === "user").map((snapshot) => snapshot.senderId));
  const agentIds = unique(snapshots.filter((snapshot) => snapshot.senderType !== "user").map((snapshot) => snapshot.senderId));
  const serverIds = unique([...liveChannels.values()].map((channel) => channel.serverId));
  const privateIds = [...liveChannels.values()].filter((channel) => channel.type === "private").map((channel) => channel.id);
  const memberKeys = new Set(userIds.length === 0 || serverIds.length === 0 ? [] : (await executor.select({ serverId: serverMembers.serverId, userId: serverMembers.userId })
    .from(serverMembers).where(and(inArray(serverMembers.serverId, serverIds), inArray(serverMembers.userId, userIds))))
    .map((row) => `${row.serverId}:${row.userId}`));
  const channelMemberKeys = new Set(userIds.length === 0 || privateIds.length === 0 ? [] : (await executor.select({ channelId: channelHumans.channelId, userId: channelHumans.userId })
    .from(channelHumans).where(and(inArray(channelHumans.channelId, privateIds), inArray(channelHumans.userId, userIds))))
    .map((row) => `${row.channelId}:${row.userId}`));
  const agentRows = agentIds.length === 0 ? [] : await executor.select({ agentId: agents.id, serverId: agents.serverId, channelId: channelAgents.channelId })
    .from(agents).innerJoin(channelAgents, eq(channelAgents.agentId, agents.id))
    .where(and(inArray(agents.id, agentIds), inArray(channelAgents.channelId, channelIds), isNull(agents.deletedAt)));
  const facts = await executor.select().from(externalMentionFacts)
    .where(inArray(externalMentionFacts.messageId, unique(snapshots.map((snapshot) => snapshot.sourceMessageId))));
  return snapshots.map((snapshot) => {
    const frozen = snapshot.bindingAuthority;
    const pairs = pairRows.filter((row) => row.binding.channelId === frozen.raftChannelId
      && row.binding.registrationId === frozen.appRegistrationId
      && row.binding.providerConversationId === frozen.providerConversationId
      && row.install.providerAuthorityId === frozen.providerAuthorityId);
    const pair = pairs.length === 1 ? pairs[0]! : null;
    if (!pair || !pair.install.providerAuthorityId || !launched.get(pair.binding.serverId)
      || pair.binding.id !== frozen.bindingId || pair.binding.connectionEpoch !== frozen.connectionEpoch) return false;
    const channel = liveChannels.get(frozen.raftChannelId);
    if (!channel) return false;
    if (snapshot.senderType === "user") {
      if (!memberKeys.has(`${channel.serverId}:${snapshot.senderId}`)) return false;
      if (channel.type === "private" && !channelMemberKeys.has(`${channel.id}:${snapshot.senderId}`)) return false;
    } else if (agentRows.filter((row) => row.agentId === snapshot.senderId && row.channelId === channel.id && row.serverId === channel.serverId).length !== 1) {
      return false;
    }
    const own = facts.filter((fact) => fact.messageId === snapshot.sourceMessageId);
    if (own.length !== snapshot.externalMentions.length) return false;
    const byProjection = new Map(own.map((fact) => [fact.projectionId, fact]));
    return snapshot.externalMentions.every((mention) => {
      const fact = byProjection.get(mention.projectionId);
      return !!fact && frozenMentionFactMatches(fact, mention);
    });
  });
}

export function createFeishuBridgeOutboundRuntime(options: FeishuBridgeOutboundRuntimeOptions): FeishuBridgeOutboundRuntime {
  const db = options.db ?? getDb();
  const now = options.now ?? currentDate;
  const { api, tokens } = options;
  const workerIntervalMs = options.workerIntervalMs ?? DEFAULT_WORKER_INTERVAL_MS;
  const leaseOwner = options.workerLeaseOwner ?? `feishu-outbound:${randomUUID()}`;
  const runWorkerOnce = options.runWorkerOnce ?? processExternalDeliveryPartitionHead;
  const takeSendSlot = createSendLimiter(options.sendsPerSecond ?? FEISHU_SENDS_PER_SECOND, () => Date.now());
  /**
   * ②: per delivery whose file preparation is not done yet, in this process: the keys already uploaded (not uploaded
   * again here). Another replica uploads them again (harmless: an upload shows nothing). The waits themselves are
   * on the delivery row (FeishuAttachmentWait), so every replica keeps them.
   */
  const attachmentPrepareStates = new Map<string, {
    keys: Map<string, { msgType: "image" | "file"; key: string }>;
    /** The last upload call's answer as far as the scope goes, and when (peng #17986). */
    lastUpload?: FeishuRecordedUpload;
  }>();
  const attachmentPrepareState = (deliveryId: string) => {
    let state = attachmentPrepareStates.get(deliveryId);
    if (!state) {
      while (attachmentPrepareStates.size >= ATTACHMENT_PREPARE_STATES_MAX) {
        attachmentPrepareStates.delete(attachmentPrepareStates.keys().next().value!);
      }
      state = { keys: new Map() };
      attachmentPrepareStates.set(deliveryId, state);
    }
    return state;
  };
  const log = (reason: string, ids: Record<string, string>) => options.log?.(
    `[feishu-bridge] outbound ${reason}${Object.entries(ids).map(([key, value]) => ` ${key}=${value}`).join("")}`,
  );
  let started = false;
  let stopped = false;
  let workersStopped = false;
  let workersStopPromise: Promise<void> | null = null;
  let timer: unknown | null = null;
  let tick: Promise<void> | null = null;
  let uninstallAdmission: (() => void) | null = null;
  const isWorkersStopped = () => stopped || workersStopped;

  const launchEnabled = feishuLaunchEnabled;
  const activePair = activeFeishuPair;

  const authorityOf = (row: NonNullable<Awaited<ReturnType<typeof activePair>>>): ProviderNeutralOutboundBindingAuthority => ({
    provider: "feishu",
    environment: row.registration.environment,
    appRegistrationId: row.registration.id,
    installId: row.install.id,
    workspaceId: row.install.providerAuthorityId!,
    connectionEpoch: row.binding.connectionEpoch,
    bindingId: row.binding.id,
    bindingEpoch: row.binding.bindingEpoch,
    // Feishu has no pair-wide audience revision: each member's row carries its own (mentions are decided at render).
    memberRevision: 1,
    contextRevision: 1,
    privacyClass: row.binding.privacyClass,
    raftChannelId: row.binding.channelId,
    providerAuthorityId: row.install.providerAuthorityId!,
    providerConversationId: row.binding.providerConversationId,
  });

  const authorizationResolver: OrdinaryMessageOutboundAuthorizationResolver = async (request) => {
    if (stopped || request.sourceText.includes("\0") || Buffer.byteLength(request.sourceText, "utf8") > MAX_SOURCE_TEXT_BYTES) return null;
    const target = await resolveExternalConversationTarget({
      executor: request.executor,
      authorityChannelId: request.requestedChannelId,
      expectedStorageChannelId: request.message.channelId,
    });
    if (!target || (target.kind === "joint" && target.role !== "host")) return null;
    const pair = await activePair(request.executor, { channelId: target.bindingChannelId });
    // The channel must belong to the pair's server.
    if (!pair || pair.binding.serverId !== target.serverId || stopped) return null;
    const authority = authorityOf(pair);
    return {
      activeRuntime: {
        level: target.level,
        authorityConversationId: target.authorityChannelId,
        runtimePredicateRevision: runtimeRevision({
          registrationId: authority.appRegistrationId, connectionEpoch: authority.connectionEpoch, bindingEpoch: authority.bindingEpoch,
        }),
        bindingAuthority: authority,
      },
      canonicalConversationId: request.message.channelId,
      canonicalRootMessageId: target.canonicalRootMessageId,
      sanitizedText: request.sourceText,
    };
  };

  const resolveCurrentRuntime: ExternalDeliveryWorkerDependencies["resolveCurrentRuntime"] = async ({ frozenSnapshot }) => {
    if (isWorkersStopped()) return { blockedReason: "runtime_stopped" };
    if (!isFeishuSnapshot(frozenSnapshot)) return { blockedReason: "not_a_feishu_delivery" };
    const frozen = frozenSnapshot.bindingAuthority;
    return db.transaction(async (tx) => {
      // The same pair (binding row and connection), resumed or not: a pair made again for the same channel and
      // group, or a reconnect, is a new authorization and never sends the old pair's queue (peng #73).
      const pair = await currentFeishuPairForDelivery(tx, frozen);
      if (!pair) return { blockedReason: "feishu_pair_inactive" };
      const authority = authorityOf(pair);
      return {
        runtimeRevision: runtimeRevision({
          registrationId: authority.appRegistrationId, connectionEpoch: authority.connectionEpoch, bindingEpoch: authority.bindingEpoch,
        }),
        bindingAuthority: authority,
      };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  };

  const leaseCredential: ExternalDeliveryWorkerDependencies["leaseCredential"] = async ({ runtime }) => {
    if (isWorkersStopped()) return null;
    const authority = runtime.bindingAuthority;
    const token = await tokens.acquire(authority.appRegistrationId);
    if (token.kind === "credentials_invalid") {
      await markFeishuInstallReauthRequired(db, {
        registrationId: authority.appRegistrationId,
        installId: authority.installId,
        connectionEpoch: authority.connectionEpoch,
        appSecretRowId: token.appSecretRowId,
        appSecretRevision: token.appSecretRevision,
        reasonCode: token.reasonCode,
        now: now(),
      });
      log("credentials_invalid", { registration: authority.appRegistrationId });
      return null;
    }
    if (token.kind !== "token") {
      log(`token_${token.kind}`, { registration: authority.appRegistrationId });
      return null;
    }
    const handle: FeishuCredentialHandle = {
      registrationId: authority.appRegistrationId,
      token: token.token,
      appSecretRevision: token.appSecretRevision,
    };
    return {
      handle,
      credentialRevision: token.appSecretRevision,
      runtimeRevision: runtime.runtimeRevision,
      provider: authority.provider,
      installId: authority.installId,
      providerAuthorityId: authority.providerAuthorityId,
      providerConversationId: authority.providerConversationId,
      connectionEpoch: authority.connectionEpoch,
      bindingId: authority.bindingId,
      bindingEpoch: authority.bindingEpoch,
    };
  };

  /**
   * The frozen members that may be a real `<at>` now: each mention's projection, still this registration's,
   * with an active, unexpired addressability row in exactly this pair and generation (peng, Tenny #73).
   * Anything unreadable is literal text.
   */
  const mentionableOpenIds = async (
    executor: DatabaseExecutor,
    snapshot: FeishuBridgeRenderSnapshot,
    authority: ProviderNeutralOutboundBindingAuthority,
    at: Date,
  ): Promise<Set<string>> => {
    const members = await feishuMentionableMembers(executor, {
      scope: {
        registrationId: authority.appRegistrationId, installId: authority.installId, tenantKey: authority.workspaceId,
        bindingId: authority.bindingId, bindingEpoch: authority.bindingEpoch, connectionEpoch: authority.connectionEpoch,
        conversationId: authority.providerConversationId,
      },
      projectionIds: snapshot.externalMentions.map((mention) => mention.projectionId),
      now: at,
    });
    // Only the member each frozen fact names (its open_id), never another one.
    return new Set(snapshot.externalMentions.flatMap((mention) => {
      const member = members.get(mention.projectionId);
      return member && member.openId === mention.externalActorId ? [member.openId] : [];
    }));
  };

  /**
   * Whether the pair a send was prepared for is still exactly current (the same binding, both epochs, active, its
   * registration and install active, the switch on): checked again before every request (peng #73).
   */
  const pairStillCurrent = async (executor: DatabaseExecutor, authority: ProviderNeutralOutboundBindingAuthority): Promise<boolean> => {
    const [row] = await executor.select({ serverId: externalChannelBindings.serverId }).from(externalChannelBindings)
      .innerJoin(externalAppRegistrations, eq(externalAppRegistrations.id, externalChannelBindings.registrationId))
      .innerJoin(externalAppInstalls, eq(externalAppInstalls.id, externalChannelBindings.installId))
      .where(and(
        eq(externalChannelBindings.id, authority.bindingId),
        eq(externalChannelBindings.state, "active"),
        eq(externalChannelBindings.bindingEpoch, authority.bindingEpoch),
        eq(externalChannelBindings.connectionEpoch, authority.connectionEpoch),
        eq(externalChannelBindings.providerConversationId, authority.providerConversationId),
        eq(externalAppRegistrations.id, authority.appRegistrationId),
        eq(externalAppRegistrations.state, "active"),
        eq(externalAppInstalls.state, "active"),
        eq(externalAppInstalls.connectionEpoch, authority.connectionEpoch),
      )).limit(1);
    return !!row && launchEnabled(executor, row.serverId);
  };

  /**
   * Before every request of an attempt (the first, a fresh token's, a fallback's): the lease is live, the pair
   * current, and the send's own authority still holds: its channel not archived or deleted, its sender still
   * allowed (the worker's frozenRenderAuthorityIsCurrent; peng #73).
   */
  const mayStillSend = async (
    deliveryId: string,
    attempt: ExternalProviderAttemptIdentity,
    authority: ProviderNeutralOutboundBindingAuthority,
    snapshot: FeishuBridgeRenderSnapshot,
  ) =>
    db.transaction(async (tx) => {
      const [delivery] = await tx.select({ id: externalOutboundDeliveries.id }).from(externalOutboundDeliveries).where(and(
        eq(externalOutboundDeliveries.id, deliveryId),
        eq(externalOutboundDeliveries.state, "dispatching"),
        eq(externalOutboundDeliveries.leaseOwner, leaseOwner),
        eq(externalOutboundDeliveries.leaseGeneration, attempt.leaseGeneration),
        gt(externalOutboundDeliveries.leaseExpiresAt, now()),
      )).limit(1);
      if (!delivery || !(await pairStillCurrent(tx, authority))) return false;
      return (await frozenRenderAuthorityIsCurrent(tx, snapshot, now())) === true;
    }, { isolationLevel: "repeatable read" });

  /**
   * Where a Raft thread reply goes: the Feishu root of its Raft root (the root's link: its thread id when it
   * has one, else its message id; F4's inbound links carry the Feishu root id as their thread id).
   */
  const threadRoot = async (
    snapshot: FeishuBridgeRenderSnapshot,
    authority: ProviderNeutralOutboundBindingAuthority,
    credentialRevision: number,
  ) => {
    const [registration] = await db.select({ providerAppId: externalAppRegistrations.providerAppId }).from(externalAppRegistrations)
      .where(eq(externalAppRegistrations.id, authority.appRegistrationId)).limit(1);
    if (!registration) return { kind: "unavailable" as const };
    const receipt = await resolveExternalThreadReceipt({
      executor: db,
      provider: "feishu",
      canonicalRootMessageId: snapshot.canonicalRootMessageId!,
      authority: {
        installId: authority.installId,
        providerAppId: registration.providerAppId,
        credentialRevision,
        providerAuthorityId: authority.providerAuthorityId,
        providerConversationId: authority.providerConversationId,
        connectionEpoch: authority.connectionEpoch,
        bindingId: authority.bindingId,
        bindingEpoch: authority.bindingEpoch,
      },
      allowArchivedForQueuedDelivery: true,
    });
    if (receipt.kind !== "found") return receipt;
    const [link] = await db.select({ providerThreadId: externalMessageLinks.providerThreadId }).from(externalMessageLinks).where(and(
      eq(externalMessageLinks.provider, "feishu"),
      eq(externalMessageLinks.installId, authority.installId),
      eq(externalMessageLinks.providerConversationId, authority.providerConversationId),
      eq(externalMessageLinks.providerMessageId, receipt.providerThreadId),
    )).limit(1);
    return { kind: "found" as const, rootMessageId: link?.providerThreadId ?? receipt.providerThreadId };
  };

  /** This delivery's earlier attempts, oldest first: their outcome and request record. */
  const attemptHistory = async (deliveryId: string) => {
    const rows = await db.select({
      outcome: externalDeliveryAttempts.outcome,
      outcomeReason: externalDeliveryAttempts.outcomeReason,
      providerRequest: externalDeliveryAttempts.providerRequest,
      createdAt: externalDeliveryAttempts.createdAt,
    }).from(externalDeliveryAttempts).where(eq(externalDeliveryAttempts.deliveryId, deliveryId))
      .orderBy(externalDeliveryAttempts.attemptNumber);
    return rows.map((row) => ({
      outcome: row.outcome, outcomeReason: row.outcomeReason, record: parseFeishuProviderRequestRecord(row.providerRequest),
      createdAt: row.createdAt,
    }));
  };
  type History = Awaited<ReturnType<typeof attemptHistory>>;

  /** The last request record of this delivery's earlier attempts (a fallback taken there is kept). */
  const lastRecord = (history: History): FeishuProviderRequestRecord | null =>
    [...history].reverse().find((attempt) => attempt.record)?.record ?? null;

  /**
   * Whether an earlier attempt may have created the message (its outcome unknown): every later send of this
   * delivery is then a resend of exactly its last recorded shape (5.6), never a new render or target.
   */
  const possiblySent = (history: History) => history.some((attempt) => attempt.outcome === "outcome_unknown");

  /**
   * 5.6: may this delivery's last recorded shape be resent automatically now? Only with the per-server flag on, a
   * readable record, within 50 minutes of that shape's first possible send, and not resent before (a resend that
   * did not bring the original message_id back is for a person).
   */
  const automaticResend = async (history: History, authority: ProviderNeutralOutboundBindingAuthority, at: Date): Promise<string | null> => {
    if (!(await autoReconcileOn(db, authority))) return "auto_reconcile_off";
    const last = lastPossiblySentShape(history);
    if (!last) return "request_record_unreadable";
    if (!withinWindow(last, at)) return "window_passed";
    if (resendsAfterUnknown(history, last.uuid) >= 1) return "resent_without_receipt";
    return null;
  };

  const autoReconcileOn = async (executor: DatabaseExecutor, authority: ProviderNeutralOutboundBindingAuthority) => {
    const [binding] = await executor.select({ serverId: externalChannelBindings.serverId }).from(externalChannelBindings)
      .where(eq(externalChannelBindings.id, authority.bindingId)).limit(1);
    return !!binding
      && (await evaluateFeatureFlag({ key: FEISHU_BRIDGE_AUTO_RECONCILE_FEATURE_FLAG_KEY, serverId: binding.serverId }, executor as Database)).enabled;
  };

  const withinWindow = (shape: FeishuRecordedShape, at: Date) => at.getTime() - Date.parse(shape.recordedAt) < FEISHU_RECONCILE_WINDOW_MS;
  /** ②: a file whose outcome is unknown: 50 minutes from that file uuid's own first possible send (peng #17986). */
  const fileWithinWindow = (entry: FeishuRecordedAttachment, at: Date) => {
    const since = feishuFileUnknownSince(entry.sendFailure);
    return since !== null && at.getTime() - since < FEISHU_RECONCILE_WINDOW_MS;
  };

  /**
   * The last shape that may have been sent: the latest attempt's last recorded shape, and only that one. If the latest
   * record cannot be read, there is none (peng #73): an earlier, readable record may name another uuid or target.
   */
  const lastPossiblySentShape = (history: History): FeishuRecordedShape | null => {
    const latest = history.at(-1)?.record;
    return latest?.shapes[latest.shapes.length - 1] ?? null;
  };

  /**
   * Resends of `uuid` after the first unknown outcome that reached Feishu, whatever it answered (a rate limit too:
   * the one automatic reconciliation is used, the rest is a person's; peng #17850). An attempt that sent nothing
   * (not sent at all, withdrawn before its request, a token refused before the resend) uses none; nor does anything
   * before the first unknown outcome.
   */
  const resendsAfterUnknown = (history: History, uuid: string) => {
    const firstUnknown = history.findIndex((attempt) => attempt.outcome === "outcome_unknown");
    if (firstUnknown < 0) return 0;
    const sentNothing = (reason: string | null) => reason !== null && (reason.startsWith("feishu_not_sent")
      || reason.startsWith(`${FEISHU_PENDING_REVIEW}:`) || ["feishu_request_not_recorded", "feishu_token_refresh_failed"].includes(reason));
    return history.slice(firstUnknown + 1).filter((attempt) => attempt.record?.shapes.at(-1)?.uuid === uuid
      && attempt.outcome !== "provider_io_started" && !sentNothing(attempt.outcomeReason)).length;
  };

  /**
   * Append a fallback shape to the attempt's record and commit it before the fallback is sent: only while the
   * attempt is still this lease's open attempt and the lease is live. False: send nothing.
   */
  const appendShape = async (
    deliveryId: string,
    attempt: ExternalProviderAttemptIdentity,
    authority: ProviderNeutralOutboundBindingAuthority,
    /** The fallback request, rendered in this transaction from what is current now; its record is appended. */
    build: (executor: DatabaseExecutor) => Promise<FeishuSendRequest>,
  ): Promise<FeishuSendRequest | null> => db.transaction(async (tx) => {
    const at = now();
    const [delivery] = await tx.select({ id: externalOutboundDeliveries.id }).from(externalOutboundDeliveries).where(and(
      eq(externalOutboundDeliveries.id, deliveryId),
      eq(externalOutboundDeliveries.state, "dispatching"),
      eq(externalOutboundDeliveries.leaseOwner, leaseOwner),
      eq(externalOutboundDeliveries.leaseGeneration, attempt.leaseGeneration),
      gt(externalOutboundDeliveries.leaseExpiresAt, at),
    )).for("update").limit(1);
    if (!delivery || !(await pairStillCurrent(tx, authority))) return null;
    const [row] = await tx.select({ providerRequest: externalDeliveryAttempts.providerRequest }).from(externalDeliveryAttempts).where(and(
      eq(externalDeliveryAttempts.id, attempt.attemptId),
      eq(externalDeliveryAttempts.deliveryId, deliveryId),
      eq(externalDeliveryAttempts.leaseGeneration, attempt.leaseGeneration),
      eq(externalDeliveryAttempts.outcome, "provider_io_started"),
    )).for("update").limit(1);
    const record = row ? parseFeishuProviderRequestRecord(row.providerRequest) : null;
    if (!record) return null;
    const request = await build(tx);
    if (!validFeishuOpaqueId(request.target)) return null;
    const next: FeishuProviderRequestRecord = {
      schema: FEISHU_PROVIDER_REQUEST_SCHEMA,
      shapes: [...record.shapes, feishuRecordedShape(request, at)],
      ...(record.attachments ? { attachments: record.attachments } : {}),
    };
    await tx.update(externalDeliveryAttempts).set({ providerRequest: next as unknown as Record<string, unknown>, updatedAt: at })
      .where(eq(externalDeliveryAttempts.id, attempt.attemptId));
    return request;
  });

  /**
   * 230002 / 232009 (5.5): pause the pair of the generation this delivery was sent in, with 4.4's notice. A late
   * answer about an earlier generation (the pair re-paired, resumed or reinstalled since) changes nothing.
   */
  const pausePair = async (authority: ProviderNeutralOutboundBindingAuthority, reason: FeishuBindingPauseReason, serverId: string | null) => {
    const flags = serverId ? await feishuPairStateNoticeFlags(serverId) : { countsUnread: false, quietForPeople: false };
    const notice = await db.transaction(async (tx) => {
      const at = now();
      const [registration] = await tx.select({ id: externalAppRegistrations.id }).from(externalAppRegistrations).where(and(
        eq(externalAppRegistrations.id, authority.appRegistrationId),
        eq(externalAppRegistrations.provider, "feishu"),
      )).for("share").limit(1);
      if (!registration) return null;
      const [install] = await tx.select({ id: externalAppInstalls.id }).from(externalAppInstalls).where(and(
        eq(externalAppInstalls.id, authority.installId),
        eq(externalAppInstalls.connectionEpoch, authority.connectionEpoch),
      )).for("share").limit(1);
      if (!install) return null;
      const [binding] = await tx.select().from(externalChannelBindings).where(and(
        eq(externalChannelBindings.id, authority.bindingId),
        eq(externalChannelBindings.bindingEpoch, authority.bindingEpoch),
        eq(externalChannelBindings.connectionEpoch, authority.connectionEpoch),
        eq(externalChannelBindings.providerConversationId, authority.providerConversationId),
      )).for("update").limit(1);
      if (!binding) return null;
      const change = reason === "provider_bot_removed"
        ? binding.state === "active" ? FEISHU_BOT_REMOVED_NOTICE : null
        : binding.stateReason === "provider_channel_deleted" ? null : FEISHU_CHAT_DISBANDED_NOTICE;
      if (!change) return null;
      const nextEpoch = binding.bindingEpoch + 1;
      await tx.update(externalChannelBindings).set({ state: "paused", stateReason: reason, bindingEpoch: nextEpoch, updatedAt: at })
        .where(eq(externalChannelBindings.id, binding.id));
      return commitFeishuLifecycleNotice(tx, {
        channelId: binding.channelId,
        text: change,
        ...flags,
        randomId: `feishu-pairing:${binding.id}:${nextEpoch}`,
      });
    });
    log(notice ? `paused_${reason}` : `pause_${reason}_not_current`, { binding: authority.bindingId });
    if (notice && options.onNotices) {
      try {
        await options.onNotices([notice]);
      } catch {
        log("notice_broadcast_failed", { binding: authority.bindingId });
      }
    }
  };


  /**
   * ②: hold this claim's dispatch lease while files are read, uploaded or sent (never shortened): only while the
   * delivery is still dispatching under this lease and the lease is live. False: stop, another worker owns it now.
   */
  const holdLease = async (deliveryId: string, leaseGeneration: number): Promise<boolean> => {
    const at = now();
    const until = new Date(at.getTime() + ATTACHMENT_LEASE_HOLD_MS);
    const rows = await db.update(externalOutboundDeliveries)
      .set({ leaseExpiresAt: sql`greatest(${externalOutboundDeliveries.leaseExpiresAt}, ${until.toISOString()}::timestamptz)` })
      .where(and(
        eq(externalOutboundDeliveries.id, deliveryId),
        eq(externalOutboundDeliveries.state, "dispatching"),
        eq(externalOutboundDeliveries.leaseOwner, leaseOwner),
        eq(externalOutboundDeliveries.leaseGeneration, leaseGeneration),
        gt(externalOutboundDeliveries.leaseExpiresAt, at),
      )).returning({ id: externalOutboundDeliveries.id });
    return rows.length === 1;
  };

  /**
   * ②: of these frozen files, the ones still in their message: not removed, the stored object still active, and the
   * message itself not deleted. Checked before each upload and again before each file message (Tenny #17986).
   */
  const stillAttachedIds = async (snapshot: FeishuBridgeRenderSnapshot, ids: readonly string[]): Promise<Set<string>> => {
    if (ids.length === 0) return new Set();
    const rows = await db.select({ id: attachmentRows.id }).from(attachmentRows)
      .innerJoin(attachmentObjects, eq(attachmentObjects.id, attachmentRows.objectId))
      .innerJoin(messages, eq(messages.id, attachmentRows.messageId))
      .where(and(
        inArray(attachmentRows.id, [...ids]),
        eq(attachmentRows.messageId, snapshot.sourceMessageId),
        isNull(attachmentRows.revokedAt),
        eq(attachmentObjects.lifecycleState, "active"),
        isNull(messages.deletedAt),
      ));
    return new Set(rows.map((row) => row.id));
  };

  /** ②: a frozen file's bytes, read once and bounded; its size (and digest, when Raft has one) must be the frozen ones. */
  const readFrozenFile = async (storage: StorageBackend, file: FeishuBridgeFrozenAttachment): Promise<
    { kind: "bytes"; bytes: Buffer } | { kind: "mismatch" } | { kind: "unreadable" }
  > => {
    let stream: Awaited<ReturnType<StorageBackend["get"]>> | undefined;
    try {
      stream = await storage.get(file.storageKey, AbortSignal.timeout(120_000));
      const hash = createHash("sha256");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        size += bytes.length;
        if (size > file.sizeBytes) return { kind: "mismatch" };
        hash.update(bytes);
        chunks.push(bytes);
      }
      if (size !== file.sizeBytes) return { kind: "mismatch" };
      if (file.contentDigest !== null && hash.digest("hex") !== file.contentDigest) return { kind: "mismatch" };
      return { kind: "bytes", bytes: Buffer.concat(chunks, size) };
    } catch (error) {
      // An object that is gone stays gone: the file stays in the notice line. Anything else is tried again.
      return isStorageNotFoundError(error) ? { kind: "mismatch" } : { kind: "unreadable" };
    } finally {
      stream?.destroy();
    }
  };

  type AttachmentPreparation =
    | { ready: true; entries: FeishuRecordedAttachment[]; upload?: FeishuRecordedUpload }
    | { ready: false; reason: string; retryAfterMs: number; quiet?: boolean };

  /**
   * ②, before the attempt starts: every frozen file planned (planFeishuAttachment), and each one Feishu can take read
   * and uploaded (private: nothing shows in the group yet). The pair, the lease and the send's own authority are
   * checked before each upload, and the file must still be in its message (not removed since it was queued). A file
   * Feishu refuses stays in the notice line (an image Feishu cannot take as an image is tried once as a file); a
   * missing `im:resource` scope leaves this and every later file there. A file an earlier attempt of this delivery,
   * or an earlier try in this process, already uploaded keeps its key.
   *
   * Anything that may pass (no answer, a rate limit, storage unreadable) makes the preparation wait, with nothing
   * sent: at least Feishu's rate-limit reset, else 30 s doubling up to 2 min, during which a look at this head does no
   * I/O. Once a file has failed that way for 5 minutes it stays in the notice line (`upload_unavailable`), as does
   * every later file that fails that way in the same try, and the body goes. One try uploads for about 30 s at most
   * and then hands the tick back (`feishu_attachment_preparing`, the keys kept), so other pairs are not held. The
   * lease is held once more before returning, so the body starts with a full lease.
   */
  const prepareAttachments = async (input: {
    snapshot: FeishuBridgeRenderSnapshot;
    handle: FeishuCredentialHandle;
    authority: ProviderNeutralOutboundBindingAuthority;
    deliveryId: string;
    leaseGeneration: number;
    previous: readonly FeishuRecordedAttachment[] | undefined;
    /** The head's state reason before this claim: a wait an earlier try (on any replica) wrote. */
    priorStateReason: string | null | undefined;
  }): Promise<AttachmentPreparation> => {
    const { snapshot, handle, authority, deliveryId } = input;
    const prior = parseFeishuAttachmentWait(input.priorStateReason);
    const startedAt = now().getTime();
    if (prior && startedAt < prior.uploadNotBefore && startedAt < prior.bodyDeadline) {
      // Nothing may be uploaded yet and the body may still wait: this look does no I/O and keeps the wait as it is.
      return { ready: false, reason: input.priorStateReason!, retryAfterMs: Math.min(prior.uploadNotBefore, prior.bodyDeadline) - startedAt, quiet: true };
    }
    // Past the body's deadline: files that still need an upload get one try (none while Feishu's wait lasts), then
    // stay in the notice line and the body goes.
    const pastDeadline = prior !== null && startedAt >= prior.bodyDeadline;
    const uploadsBlocked = prior !== null && startedAt < prior.uploadNotBefore;
    /** A failure that may pass: wait (nothing sent), or past the body's deadline, this file stays in the notice line. */
    const mayPass = (why: string, retryAfterMs = 0): AttachmentPreparation | "give_up" => {
      if (pastDeadline) {
        log("attachment_upload_gave_up", { delivery: deliveryId, reason: why });
        return "give_up";
      }
      const at = now().getTime();
      const failures = prior?.failures ?? 0;
      const backoff = Math.min(ATTACHMENT_PREPARE_MAX_WAIT_MS, ATTACHMENT_PREPARE_RETRY_MS * 2 ** failures);
      const wait = Math.max(backoff, Number.isFinite(retryAfterMs) ? retryAfterMs : 0);
      const next: FeishuAttachmentWait = {
        bodyDeadline: prior?.bodyDeadline ?? at + ATTACHMENT_PREPARE_BUDGET_MS,
        uploadNotBefore: at + wait,
        failures: failures + 1,
        why,
      };
      log(why, { delivery: deliveryId });
      return { ready: false, reason: formatFeishuAttachmentWait(next), retryAfterMs: Math.min(next.uploadNotBefore, next.bodyDeadline) - at, quiet: true };
    };
    const entries: FeishuRecordedAttachment[] = [];
    let token = handle.token;
    let scopeMissing = false;
    const stillAttached = await stillAttachedIds(snapshot, snapshot.attachments.map((file) => file.sourceAttachmentId));
    let uploadsThisTry = 0;
    for (const [position, file] of snapshot.attachments.entries()) {
      const unsynced = (reason: NonNullable<FeishuRecordedAttachment["unsyncedReason"]>) => entries.push({
        sourceAttachmentId: file.sourceAttachmentId, position, msgType: null, key: null, uuid: null,
        unsyncedReason: reason, messageId: null, sendFailure: null,
      });
      const plan = planFeishuAttachment(file, position);
      if (plan.kind === "unsynced") {
        unsynced(plan.reason);
        continue;
      }
      if (scopeMissing) {
        unsynced("scope_missing");
        continue;
      }
      const sent = (msgType: "image" | "file", key: string) => entries.push({
        sourceAttachmentId: file.sourceAttachmentId, position, msgType, key, uuid: feishuAttachmentUuid(deliveryId, position),
        unsyncedReason: null, messageId: null, sendFailure: null,
      });
      const earlier = input.previous?.find((entry) => entry.sourceAttachmentId === file.sourceAttachmentId && entry.position === position);
      if (earlier && earlier.unsyncedReason === null && earlier.msgType && earlier.key) {
        sent(earlier.msgType, earlier.key);
        continue;
      }
      const uploadedBefore = attachmentPrepareStates.get(deliveryId)?.keys.get(`${position}:${file.sourceAttachmentId}`);
      if (uploadedBefore) {
        sent(uploadedBefore.msgType, uploadedBefore.key);
        continue;
      }
      if (!stillAttached.has(file.sourceAttachmentId)) {
        // Removed from its message (or its stored object retired) since it was queued: never uploaded.
        unsynced("source_removed");
        continue;
      }
      if (uploadsBlocked) {
        // Past the body's deadline while Feishu still asks to wait: not tried, the body goes without it.
        unsynced("upload_unavailable");
        continue;
      }
      if (uploadsThisTry > 0 && now().getTime() - startedAt >= ATTACHMENT_PREPARE_SLICE_MS) {
        // The rest next time this head is looked at (the keys so far are kept): other pairs go first. A wait an
        // earlier try wrote is kept (its deadline still counts).
        return { ready: false, reason: input.priorStateReason && prior ? input.priorStateReason : "feishu_attachment_preparing", retryAfterMs: 0, quiet: true };
      }
      uploadsThisTry += 1;
      if (!(await holdLease(deliveryId, input.leaseGeneration)) || !(await pairStillCurrent(db, authority))
        || (await frozenRenderAuthorityIsCurrent(db, snapshot, now())) !== true) {
        return { ready: false, reason: "feishu_attachment_authority_changed", retryAfterMs: 1_000 };
      }
      const storage = options.storage === undefined ? getStorage() : options.storage;
      const source = storage ? await readFrozenFile(storage, file) : { kind: "unreadable" as const };
      if (source.kind === "mismatch") {
        log("attachment_source_mismatch", { delivery: deliveryId });
        unsynced("source_mismatch");
        continue;
      }
      if (source.kind === "unreadable") {
        const waited = mayPass(storage ? "feishu_attachment_source_unreadable" : "feishu_attachment_storage_unavailable");
        if (waited !== "give_up") return waited;
        unsynced("upload_unavailable");
        continue;
      }
      const upload = async (as: "image" | "file") => {
        const once = async (current: string) => {
          await takeSendSlot(handle.registrationId);
          return as === "image"
            ? api.uploadImage(current, { bytes: source.bytes })
            : api.uploadFile(current, {
              fileType: plan.kind === "file" ? plan.fileType : feishuFileType(file.filename, file.mimeType),
              fileName: feishuUploadFileName(file.filename),
              bytes: source.bytes,
            });
        };
        const first = await once(token);
        if (first.ok || first.kind !== "token_invalid") return first;
        tokens.invalidate(handle.registrationId);
        const fresh = await tokens.acquire(handle.registrationId);
        if (fresh.kind !== "token" || fresh.appSecretRevision !== handle.appSecretRevision) return first;
        token = fresh.token;
        return once(token);
      };
      let msgType: "image" | "file" = plan.kind;
      let result = await upload(msgType);
      if (!result.ok && result.kind === "refused" && msgType === "image") {
        // Feishu could not take it as an image (a GIF too large, a format it reads otherwise): a file still works.
        msgType = "file";
        result = await upload(msgType);
      }
      if (result.ok || result.kind === "scope_missing") {
        attachmentPrepareState(deliveryId).lastUpload = { result: result.ok ? "ok" : "scope_missing", at: now().toISOString() };
      }
      if (result.ok) {
        attachmentPrepareState(deliveryId).keys.set(`${position}:${file.sourceAttachmentId}`, { msgType, key: result.key });
        sent(msgType, result.key);
        continue;
      }
      let waited: AttachmentPreparation | "give_up";
      switch (result.kind) {
        case "scope_missing":
          // The owner adds im:resource in the developer console; until then files stay in the notice line.
          log("attachment_scope_missing", { delivery: deliveryId, registration: handle.registrationId });
          scopeMissing = true;
          unsynced("scope_missing");
          continue;
        case "refused":
          log("attachment_upload_refused", { delivery: deliveryId });
          unsynced(`upload_refused:${result.code === null ? "unknown" : `feishu_${result.code}`}`);
          continue;
        case "rate_limited":
          waited = mayPass("feishu_attachment_upload_rate_limited", feishuRateLimitRetryAfterMs(result.rateLimitReset));
          break;
        case "token_invalid":
          waited = mayPass("feishu_token_refresh_failed");
          break;
        case "unavailable":
          waited = mayPass("feishu_attachment_upload_unavailable");
          break;
      }
      if (waited !== "give_up") return waited;
      unsynced("upload_unavailable");
    }
    // The body goes next with a full lease, however long the last file took.
    if (!(await holdLease(deliveryId, input.leaseGeneration))) {
      return { ready: false, reason: "feishu_attachment_authority_changed", retryAfterMs: 1_000 };
    }
    const upload = attachmentPrepareStates.get(deliveryId)?.lastUpload;
    attachmentPrepareStates.delete(deliveryId);
    return { ready: true, entries, ...(upload ? { upload } : {}) };
  };

  /**
   * ②: write the files' entries (message ids, send failures), and the body once Feishu created it, into this
   * attempt's record: only while the attempt is still this lease's open attempt and the lease is live. False: stop.
   */
  const writeAttachmentEntries = (
    deliveryId: string,
    attempt: ExternalProviderAttemptIdentity,
    entries: readonly FeishuRecordedAttachment[],
    body?: FeishuRecordedBody,
  ) =>
    db.transaction(async (tx) => {
      const at = now();
      const [delivery] = await tx.select({ id: externalOutboundDeliveries.id }).from(externalOutboundDeliveries).where(and(
        eq(externalOutboundDeliveries.id, deliveryId),
        eq(externalOutboundDeliveries.state, "dispatching"),
        eq(externalOutboundDeliveries.leaseOwner, leaseOwner),
        eq(externalOutboundDeliveries.leaseGeneration, attempt.leaseGeneration),
        gt(externalOutboundDeliveries.leaseExpiresAt, at),
      )).for("update").limit(1);
      if (!delivery) return false;
      const [row] = await tx.select({ providerRequest: externalDeliveryAttempts.providerRequest }).from(externalDeliveryAttempts).where(and(
        eq(externalDeliveryAttempts.id, attempt.attemptId),
        eq(externalDeliveryAttempts.deliveryId, deliveryId),
        eq(externalDeliveryAttempts.leaseGeneration, attempt.leaseGeneration),
        eq(externalDeliveryAttempts.outcome, "provider_io_started"),
      )).for("update").limit(1);
      const record = row ? parseFeishuProviderRequestRecord(row.providerRequest) : null;
      if (!record) return false;
      const next: FeishuProviderRequestRecord = {
        ...record, attachments: entries.map((entry) => ({ ...entry })), ...(body ? { body: { ...body } } : {}),
      };
      await tx.update(externalDeliveryAttempts).set({ providerRequest: next as unknown as Record<string, unknown>, updatedAt: at })
        .where(eq(externalDeliveryAttempts.id, attempt.attemptId));
      return true;
    });

  /** ②: where the file messages stand after a pass: all done, or the delivery waits (it stays open, peng #17986). */
  type FileStep =
    | { kind: "done" }
    | { kind: "rate_limited"; retryAfterMs: number }
    | { kind: "transient_failure"; reasonCode: string; baseDelayMs: number }
    | { kind: "outcome_unknown"; reasonCode: string };

  /**
   * ②, after the body is created: one image / file message per file still to go, in order, to the body's place (the
   * group, or the body's thread; `reply` when the body fell back to a reply without a thread), each with its own
   * uuid. Each request goes only after the limiter, with the lease held and the send's authority current
   * (mayStillSend), and only while the file is still in its message (else `source_removed`, not sent). The record is
   * written after each file.
   *
   * - Refused for good: recorded (`sendFailure`), the next file goes.
   * - Definitely not created (a rate limit up to 10 s, a failure Feishu says created nothing, a request that never
   *   left): tried again here with the same uuid, at most 3 times; a longer rate limit or the third failure ends the
   *   pass and the delivery waits as a rate limit / passing failure would (the shared worker's backoff and budget,
   *   and the manager's list): the next attempt sends only the files left.
   * - Outcome unknown (it may exist): never sent again here (peng #17986). The file is marked `unknown:` and the
   *   delivery's outcome is unknown: a resend of it follows the body's rules (the auto-reconcile flag, 50 minutes,
   *   once; `reconcile` checks them again before the request), else a person decides.
   */
  const sendAttachments = async (input: {
    deliveryId: string;
    attempt: ExternalProviderAttemptIdentity;
    authority: ProviderNeutralOutboundBindingAuthority;
    snapshot: FeishuBridgeRenderSnapshot;
    handle: FeishuCredentialHandle;
    entries: FeishuRecordedAttachment[];
    place: { shape: FeishuSendShape; target: string };
    body: FeishuRecordedBody;
    /** Before resending a file whose outcome was unknown: a reason it may not go now (pending review), or null. */
    reconcile: (entry: FeishuRecordedAttachment) => Promise<string | null>;
  }): Promise<FileStep> => {
    const { deliveryId, attempt, authority, snapshot, handle, place, body } = input;
    let token = handle.token;
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, options.attachmentRetryWaitMs ? options.attachmentRetryWaitMs(ms) : ms));
    const write = () => writeAttachmentEntries(deliveryId, attempt, input.entries, body);
    const notCurrent = (reasonCode: string): FileStep => ({ kind: "transient_failure", reasonCode, baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS });
    for (const entry of input.entries) {
      if (!feishuAttachmentPending(entry) || !entry.msgType || !entry.key || !entry.uuid) continue;
      if (!(await stillAttachedIds(snapshot, [entry.sourceAttachmentId])).has(entry.sourceAttachmentId)) {
        // Removed from its message (or the message deleted) since it was uploaded: its message is not sent. The body's
        // notice line already counted it as sent, so it is recorded here only.
        log("attachment_source_removed", { delivery: deliveryId, binding: authority.bindingId });
        entry.sendFailure = "source_removed";
        if (!(await write())) return notCurrent("feishu_attachment_lease_lost");
        continue;
      }
      const wasUnknown = entry.sendFailure !== null;
      const unknownBefore = entry.sendFailure;
      if (wasUnknown) {
        const why = await input.reconcile(entry);
        if (why) return { kind: "outcome_unknown", reasonCode: why };
      }
      // This file uuid's first possible send: kept from the marker on a resend, else this attempt's first request.
      let firstSendMs = wasUnknown ? feishuFileUnknownSince(entry.sendFailure) : null;
      const content = feishuAttachmentContent(entry);
      const path = feishuSendPath(place);
      const request = place.shape === "create"
        ? { receive_id: place.target, msg_type: entry.msgType, content, uuid: entry.uuid }
        : { msg_type: entry.msgType, content, reply_in_thread: place.shape === "reply_in_thread", uuid: entry.uuid };
      let outcome: FeishuSendOutcome | null = null;
      // A resend of a file whose outcome was unknown is one request (a refused token's refresh aside): once Feishu
      // answered it, it is used, whatever the answer (peng #17986).
      const tries = wasUnknown ? 2 : ATTACHMENT_SEND_TRIES;
      for (let tryNumber = 0; tryNumber < tries; tryNumber += 1) {
        if (!(await holdLease(deliveryId, attempt.leaseGeneration))) return notCurrent("feishu_attachment_lease_lost");
        await takeSendSlot(handle.registrationId);
        if (!(await mayStillSend(deliveryId, attempt, authority, snapshot))) {
          log("attachment_send_authority_changed", { delivery: deliveryId });
          return notCurrent("feishu_send_authority_changed");
        }
        firstSendMs ??= now().getTime();
        if (wasUnknown && tryNumber === 0) {
          // The one reconciling resend is used up before it leaves (peng #17986): a replica that takes over after a
          // lost lease reads `unknown_again:` and leaves the file for a person. Put back only if it never left.
          entry.sendFailure = feishuFileUnknownMarker(true, firstSendMs, "feishu_reconcile_sent");
          if (!(await write())) return notCurrent("feishu_attachment_lease_lost");
        }
        outcome = classifyFeishuSendAttempt(await api.sendMessage(token, { path, body: request }), {
          shape: place.shape,
          threadRootMessageId: place.shape === "create" ? null : place.target,
          // A file message never takes a fallback: it goes where the body went.
          fallbacksTaken: ["reply_without_thread", "top_level"],
        });
        if (outcome.kind === "token_invalid") {
          tokens.invalidate(handle.registrationId);
          const fresh = await tokens.acquire(handle.registrationId);
          if (fresh.kind !== "token" || fresh.appSecretRevision !== handle.appSecretRevision) return notCurrent("feishu_token_refresh_failed");
          token = fresh.token;
          continue;
        }
        if (wasUnknown) break;
        if (outcome.kind === "rate_limited") {
          if (outcome.retryAfterMs > ATTACHMENT_MAX_INLINE_WAIT_MS) break;
          await wait(outcome.retryAfterMs);
          continue;
        }
        if (outcome.kind === "transient_failure") {
          // Created nothing: the same uuid again.
          await wait(1_000);
          continue;
        }
        break;
      }
      log(`attachment_${outcome?.kind ?? "not_sent"}`, { delivery: deliveryId, binding: authority.bindingId });
      if (outcome?.kind === "accepted") {
        entry.messageId = outcome.providerMessageId;
        entry.sendFailure = null;
        if (!(await write())) return notCurrent("feishu_attachment_lease_lost");
        continue;
      }
      const neverLeft = outcome?.kind === "transient_failure" && outcome.reasonCode.startsWith("feishu_not_sent");
      if (wasUnknown && neverLeft) entry.sendFailure = unknownBefore;
      if (outcome && (outcome.kind === "outcome_unknown" || (wasUnknown && !neverLeft))) {
        // It may exist (or a resend of it reached Feishu without bringing it back): never sent again here; the next
        // try is a reconciliation (flag, window, once), and after a resend that reached Feishu, a person's.
        if (outcome.kind === "deterministic_failure" && outcome.pauseBinding) {
          const [binding] = await db.select({ serverId: externalChannelBindings.serverId }).from(externalChannelBindings)
            .where(eq(externalChannelBindings.id, authority.bindingId)).limit(1);
          await pausePair(authority, outcome.pauseBinding, binding?.serverId ?? null);
        }
        const { reasonCode } = outcome;
        entry.sendFailure = feishuFileUnknownMarker(wasUnknown, firstSendMs ?? now().getTime(), reasonCode);
        await write();
        return { kind: "outcome_unknown", reasonCode: `feishu_attachment_${reasonCode}`.slice(0, 160) };
      }
      if (outcome?.kind === "rate_limited") {
        if (!(await write())) return notCurrent("feishu_attachment_lease_lost");
        return { kind: "rate_limited", retryAfterMs: outcome.retryAfterMs };
      }
      if (!outcome || outcome.kind === "transient_failure") {
        if (!(await write())) return notCurrent("feishu_attachment_lease_lost");
        return notCurrent(outcome?.reasonCode ?? "feishu_not_sent");
      }
      // Refused for good (or a fallback a file never takes): recorded, the next file goes.
      entry.sendFailure = outcome.reasonCode.slice(0, 160);
      if (!(await write())) return notCurrent("feishu_attachment_lease_lost");
      if (outcome.kind === "deterministic_failure" && outcome.pauseBinding) {
        const [binding] = await db.select({ serverId: externalChannelBindings.serverId }).from(externalChannelBindings)
          .where(eq(externalChannelBindings.id, authority.bindingId)).limit(1);
        await pausePair(authority, outcome.pauseBinding, binding?.serverId ?? null);
        return notCurrent("feishu_pair_paused");
      }
    }
    return { kind: "done" };
  };

  /**
   * ②: the worker's result for a body Feishu created and the file messages after it. A wait never runs past the
   * files' follow-up deadline (peng #17986): the head is looked at again by then, and the continuation gives up the
   * files left without sending them (so a longer wait Feishu asked for is still kept) and the pair's queue moves on.
   * `priorAttempts` bounds the worker's backoff exponent for a passing failure.
   */
  const withFiles = (
    body: FeishuRecordedBody,
    step: FileStep,
    reconciled: boolean,
    followUpDeadline: number,
    priorAttempts: number,
  ): ExternalDeliveryProviderResult => {
    if (step.kind === "done") {
      return { kind: "accepted", providerMessageId: body.messageId, providerThreadId: body.threadId, ...(reconciled ? { reconciled: true } : {}) };
    }
    const left = Math.max(1_000, followUpDeadline - now().getTime());
    if (step.kind === "rate_limited") return { ...step, retryAfterMs: Math.min(step.retryAfterMs, left) };
    if (step.kind === "transient_failure") {
      const growth = 2 ** Math.min(24, priorAttempts);
      if (step.baseDelayMs * growth <= left) return step;
      const base = Math.floor(left / growth);
      return base >= 1_000 ? { ...step, baseDelayMs: base } : { kind: "rate_limited", retryAfterMs: Math.min(left, FEISHU_TRANSIENT_BASE_DELAY_MS) };
    }
    return step;
  };

  /**
   * ②: whether a passing failure of this attempt would leave the head for a person: the shared worker stops claiming
   * a head after 3 such attempts, or at its failure budget. Read from the delivery before this attempt's outcome.
   */
  const lastAutomaticAttempt = async (deliveryId: string) => {
    const [row] = await db.select({
      ambiguity: externalOutboundDeliveries.ambiguityBudgetProviderAttempts,
      failures: externalOutboundDeliveries.dispatchedFailureAttempts,
    }).from(externalOutboundDeliveries).where(eq(externalOutboundDeliveries.id, deliveryId)).limit(1);
    return !row || row.ambiguity + 1 >= SLACK_BRIDGE_MAX_AUTOMATIC_PROVIDER_ATTEMPTS_AFTER_AMBIGUITY
      || row.failures + 1 >= SLACK_BRIDGE_MAX_FAILURE_ATTEMPTS;
  };

  /**
   * ②: the worker's result once the body exists. A passing failure on the last automatic attempt (Tenny #17986) does
   * not leave a wait nobody comes back to: the files that never went are given up here (`gave_up:<code>`), the
   * delivery is accepted as its body and the pair's queue moves on, as at the follow-up budget. A file whose outcome
   * is unknown is a reconciliation instead: the delivery is left for a person.
   */
  const finishFiles = async (input: {
    deliveryId: string;
    attempt: ExternalProviderAttemptIdentity;
    authority: ProviderNeutralOutboundBindingAuthority;
    body: FeishuRecordedBody;
    entries: FeishuRecordedAttachment[];
    step: FileStep;
    reconciled: boolean;
    followUpDeadline: number;
    priorAttempts: number;
  }): Promise<ExternalDeliveryProviderResult> => {
    const { step } = input;
    if (step.kind === "transient_failure" && (await lastAutomaticAttempt(input.deliveryId))) {
      if (input.entries.some((entry) => feishuAttachmentPending(entry) && entry.sendFailure !== null)) {
        return { kind: "outcome_unknown", reasonCode: pendingReview("file_outcome_unknown") };
      }
      for (const entry of input.entries) {
        if (feishuAttachmentPending(entry)) entry.sendFailure = `${FEISHU_FILE_GAVE_UP}${step.reasonCode}`.slice(0, 160);
      }
      log("attachment_follow_up_gave_up", { delivery: input.deliveryId, binding: input.authority.bindingId });
      if (!(await writeAttachmentEntries(input.deliveryId, input.attempt, input.entries, input.body))) return step;
      return withFiles(input.body, { kind: "done" }, input.reconciled, input.followUpDeadline, input.priorAttempts);
    }
    return withFiles(input.body, step, input.reconciled, input.followUpDeadline, input.priorAttempts);
  };

  /**
   * ②: the files of the last record, as a continuation starts from them. When that attempt's outcome is unknown and
   * no file says so (the lease ran out while a file message was in flight), the first file still to go may exist:
   * it is marked `unknown:` so it is resent only as a reconciliation.
   */
  const continuationEntries = (history: History, attachments: readonly FeishuRecordedAttachment[]): FeishuRecordedAttachment[] => {
    const entries = attachments.map((entry) => ({ ...entry }));
    const lostMidway = history.at(-1)?.outcome === "outcome_unknown"
      && !entries.some((entry) => feishuAttachmentPending(entry) && entry.sendFailure !== null);
    const inFlight = lostMidway ? entries.find(feishuAttachmentPending) : undefined;
    // Its first possible send is no earlier than that attempt's start.
    if (inFlight) inFlight.sendFailure = feishuFileUnknownMarker(false, history.at(-1)!.createdAt.getTime(), "feishu_attempt_lost");
    return entries;
  };

  /**
   * ②: a delivery whose body Feishu already created, with files still to go (the last record names the body): this
   * attempt sends only those files, to the body's place, and is accepted as the body once they are done. The body is
   * never sent again. A file whose outcome was unknown is resent only as the body's reconciliation allows.
   */
  const prepareFileContinuation = (input: {
    snapshot: FeishuBridgeRenderSnapshot;
    handle: FeishuCredentialHandle;
    authority: ProviderNeutralOutboundBindingAuthority;
    deliveryId: string;
    history: History;
    record: FeishuProviderRequestRecord & { body: FeishuRecordedBody; attachments: FeishuRecordedAttachment[] };
    automatic: boolean;
  }): ExternalProviderPreparation<ExternalDeliveryProviderResult> => {
    const { snapshot, handle, authority, deliveryId, record } = input;
    const last = record.shapes[record.shapes.length - 1]!;
    const entries = continuationEntries(input.history, record.attachments);
    // The follow-up budget: files that never went (not one whose outcome is unknown: that one is a reconciliation,
    // for the flag or a person) are given up, and this attempt only records that.
    // Counted from the attempt that sent the body (not the body's first possible send, which may be much earlier).
    const followUps = input.history.filter((attempt) => attempt.record?.body).length;
    const bodySentFrom = input.history.find((attempt) => attempt.record?.body)?.createdAt.getTime() ?? Date.parse(last.recordedAt);
    const followUpDeadline = bodySentFrom + FILE_FOLLOW_UP_BUDGET_MS;
    const overBudget = followUps >= FILE_FOLLOW_UP_ATTEMPTS || now().getTime() >= followUpDeadline;
    if (overBudget) {
      for (const entry of entries) {
        if (feishuAttachmentPending(entry) && entry.sendFailure === null) {
          const lastFailure = input.history.at(-1)?.outcomeReason ?? "not_sent";
          entry.sendFailure = `${FEISHU_FILE_GAVE_UP}${lastFailure}`.slice(0, 160);
        }
      }
    }
    let recorded = false;
    return {
      ready: true,
      async requestRecord(executor) {
        if (!(await pairStillCurrent(executor, authority))) return { kind: "blocked", reason: "feishu_pair_changed" };
        recorded = true;
        return {
          kind: "record",
          providerRequest: { schema: FEISHU_PROVIDER_REQUEST_SCHEMA, shapes: record.shapes, attachments: entries, body: record.body },
        };
      },
      async dispatch(attempt) {
        if (!attempt || !recorded) {
          return { kind: "transient_failure", reasonCode: "feishu_request_not_recorded", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS };
        }
        if (overBudget) {
          log("attachment_follow_up_gave_up", { delivery: deliveryId, binding: authority.bindingId });
          if (!(await writeAttachmentEntries(deliveryId, attempt, entries, record.body))) {
            return { kind: "transient_failure", reasonCode: "feishu_attachment_lease_lost", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS };
          }
        }
        const step = await sendAttachments({
          deliveryId, attempt, authority, snapshot, handle, entries, place: { shape: last.shape, target: last.target }, body: record.body,
          reconcile: async (entry) => {
            if (!input.automatic) return null;
            if (!(await autoReconcileOn(db, authority))) return pendingReview("auto_reconcile_off");
            if (!fileWithinWindow(entry, now())) return pendingReview("window_passed");
            return null;
          },
        });
        log(`files_${step.kind}`, { delivery: deliveryId, binding: authority.bindingId });
        return finishFiles({
          deliveryId, attempt, authority, body: record.body, entries, step, reconciled: possiblySent(input.history),
          followUpDeadline, priorAttempts: input.history.length,
        });
      },
    };
  };

  /**
   * ②: before any token, for a delivery whose body exists and files are still to go: ready, unless a file's outcome
   * is unknown and its resend is not allowed now (the body's rules: flag on, within 50 minutes, one automatic resend;
   * a person's retry always may). Null: not such a delivery.
   */
  const fileContinuationGate = async (history: History, authority: ProviderNeutralOutboundBindingAuthority, auditedRetry: boolean): Promise<string | null | "ready"> => {
    const record = history.at(-1)?.record;
    if (!record?.body || !record.attachments) return null;
    if (auditedRetry) return "ready";
    const pending = continuationEntries(history, record.attachments).filter((entry) => feishuAttachmentPending(entry) && entry.sendFailure !== null);
    if (pending.length === 0) return "ready";
    if (pending.some((entry) => entry.sendFailure!.startsWith(FEISHU_FILE_UNKNOWN_AGAIN))) return "resent_without_receipt";
    if (!(await autoReconcileOn(db, authority))) return "auto_reconcile_off";
    if (pending.some((entry) => !fileWithinWindow(entry, now()))) return "window_passed";
    return "ready";
  };

  /**
   * 5.6: resend exactly the last recorded shape: same uuid, target, endpoint and body. The body is rebuilt from the
   * frozen snapshot with the open_ids that shape wrote as `<at>` and must match its digest; each of those members
   * must still be a real mention (a member who lost it keeps the delivery for a person; a member who was plain text
   * is never made a mention). No fallback is taken from a resend.
   */
  const prepareResend = async (input: {
    snapshot: FeishuBridgeRenderSnapshot;
    handle: FeishuCredentialHandle;
    authority: ProviderNeutralOutboundBindingAuthority;
    deliveryId: string;
    history: History;
    /** Not a person's retry: `feishu_bridge_auto_reconcile_v0` is read again before the attempt starts. */
    automatic: boolean;
  }): Promise<ExternalProviderPreparation<ExternalDeliveryProviderResult>> => {
    const { snapshot, handle, authority, deliveryId } = input;
    await options.beforeResendChecksForTests?.(deliveryId);
    /**
     * Only a person can settle `why`. A person's resend refused here is refused for good (peng #17905): the worker
     * uses that retry decision up in the same transaction that hands the head back for review, under its lease
     * (releaseClaim), so the deliveries list stops showing it as requested and the latest page decides again, while a
     * page from before still reads back its own decision. A passing block (no token, the pair changing) is not this:
     * the decision stays for the next try.
     */
    const review = (why: string) => ({
      ready: false as const, reason: pendingReview(why), retryAfterMs: 10 * 60_000,
      ...(input.automatic ? {} : { refusesRetryDecision: true as const }),
    });
    const last = lastPossiblySentShape(input.history);
    if (!last) return review("request_record_unreadable");
    // ②: the files as that record lists them (the body's notice line counts the ones not sent); copied into this
    // attempt's record, then the ones not known as created are sent again with their own uuids.
    const lastAttachments = input.history.at(-1)?.record?.attachments;
    const resendEntries = lastAttachments?.map((entry) => ({ ...entry }));
    const recordedMentions = new Set(last.mentionedOpenIds);
    const stillMentionable = (current: ReadonlySet<string>) => [...recordedMentions].every((openId) => current.has(openId));
    if (!stillMentionable(await mentionableOpenIds(db, snapshot, authority, now()))) return review("mentions_changed");
    const resend = renderFeishuSendRequest({
      snapshot, deliveryId, mentionableOpenIds: recordedMentions, shape: last.shape, target: last.target, fallback: last.fallback,
      sentAttachmentCount: feishuSentAttachmentCount({ attachments: lastAttachments }),
      // The renderer that shape was sent with: a delivery recorded before a renderer change rebuilds its own bytes.
      renderer: last.renderer,
    });
    const rebuilt = feishuRecordedShape(resend, new Date(last.recordedAt));
    if (rebuilt.uuid !== last.uuid || rebuilt.contentSha256 !== last.contentSha256 || rebuilt.msgType !== last.msgType
      || rebuilt.renderer !== last.renderer || rebuilt.target !== last.target || rebuilt.endpoint !== last.endpoint) {
      return review("request_not_rebuildable");
    }
    let recorded = false;
    await options.afterPrepareForTests?.(deliveryId);
    return {
      ready: true,
      async requestRecord(executor) {
        if (!(await pairStillCurrent(executor, authority))) return { kind: "blocked", reason: "feishu_pair_changed" };
        if (input.automatic) {
          if (!(await autoReconcileOn(executor, authority))) return { kind: "blocked", reason: pendingReview("auto_reconcile_off") };
          if (!withinWindow(last, now())) return { kind: "blocked", reason: pendingReview("window_passed") };
        }
        if (!stillMentionable(await mentionableOpenIds(executor, snapshot, authority, now()))) {
          return {
            kind: "blocked", reason: pendingReview("mentions_changed"),
            ...(input.automatic ? {} : { refusesRetryDecision: true as const }),
          };
        }
        recorded = true;
        return {
          kind: "record",
          providerRequest: { schema: FEISHU_PROVIDER_REQUEST_SCHEMA, shapes: [rebuilt], ...(resendEntries ? { attachments: resendEntries } : {}) },
        };
      },
      async dispatch(attempt) {
        if (!attempt || !recorded) {
          return { kind: "transient_failure", reasonCode: "feishu_request_not_recorded", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS };
        }
        const classify = (sent: Awaited<ReturnType<FeishuOpenApi["sendMessage"]>>) => classifyFeishuSendAttempt(sent, {
          shape: resend.shape,
          threadRootMessageId: resend.shape === "create" ? null : resend.target,
          fallbacksTaken: ["reply_without_thread", "top_level"],
        });
        // As every request, after the limiter's or a token's wait: the lease live, the pair and the send's own
        // authority current, every member this shape writes as `<at>` still a real mention, and for an automatic
        // resend the flag still on and the 50 minutes not passed (peng #73). Otherwise nothing is sent and the
        // outcome stays as unknown as it was, for a person.
        const sendOnce = async (token: string): Promise<FeishuSendOutcome> => {
          await takeSendSlot(handle.registrationId);
          if (!(await mayStillSend(deliveryId, attempt, authority, snapshot))) {
            return { kind: "outcome_unknown", reasonCode: pendingReview("send_authority_changed") };
          }
          if (!stillMentionable(await mentionableOpenIds(db, snapshot, authority, now()))) {
            return { kind: "outcome_unknown", reasonCode: pendingReview("mentions_changed") };
          }
          if (input.automatic && !(await autoReconcileOn(db, authority))) {
            return { kind: "outcome_unknown", reasonCode: pendingReview("auto_reconcile_off") };
          }
          if (input.automatic && !withinWindow(last, now())) return { kind: "outcome_unknown", reasonCode: pendingReview("window_passed") };
          return classify(await api.sendMessage(token, { path: feishuSendPath(resend), body: feishuSendBody(resend) }));
        };
        let outcome = await sendOnce(handle.token);
        if (outcome.kind === "token_invalid") {
          tokens.invalidate(handle.registrationId);
          const fresh = await tokens.acquire(handle.registrationId);
          outcome = fresh.kind === "token" && fresh.appSecretRevision === handle.appSecretRevision
            ? await sendOnce(fresh.token)
            : { kind: "transient_failure", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS, reasonCode: "feishu_token_refresh_failed" };
        }
        if (outcome.kind === "deterministic_failure" && outcome.pauseBinding) {
          const [binding] = await db.select({ serverId: externalChannelBindings.serverId }).from(externalChannelBindings)
            .where(eq(externalChannelBindings.id, authority.bindingId)).limit(1);
          await pausePair(authority, outcome.pauseBinding, binding?.serverId ?? null);
        }
        log(`resend_${outcome.kind}`, { delivery: deliveryId, binding: authority.bindingId });
        if (outcome.kind === "accepted" && resendEntries?.some(feishuAttachmentPending)) {
          // The body is known now: recorded first, so a later attempt sends only the files left.
          const body = { messageId: outcome.providerMessageId, threadId: outcome.providerThreadId };
          const bodyAt = now().getTime();
          if (!(await writeAttachmentEntries(deliveryId, attempt, resendEntries, body))) {
            return { kind: "transient_failure", reasonCode: "feishu_attachment_lease_lost", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS };
          }
          const step = await sendAttachments({
            deliveryId, attempt, authority, snapshot, handle, entries: resendEntries, place: { shape: resend.shape, target: resend.target },
            body, reconcile: async () => null,
          });
          return finishFiles({
            deliveryId, attempt, authority, body, entries: resendEntries, step, reconciled: true,
            followUpDeadline: bodyAt + FILE_FOLLOW_UP_BUDGET_MS, priorAttempts: input.history.length,
          });
        }
        // 5.6: a resend Feishu refuses (an error, not the original message; the bot removed or the group gone too:
        // the pair is paused above) leaves the outcome as unknown as before: for a person, never dead on Feishu's
        // word about a repeated uuid (staging 8.5 item 8 checks that answer).
        if (outcome.kind === "deterministic_failure") {
          return { kind: "outcome_unknown", reasonCode: `feishu_resend_refused:${outcome.reasonCode}`.slice(0, 160) };
        }
        const result = workerResult(outcome);
        return result.kind === "accepted" ? { ...result, reconciled: true } : result;
      },
    };
  };

  /**
   * Before any token: a delivery that may already have been sent is resent only as 5.6 allows, automatically or on a
   * person's retry decision; otherwise it is marked for review (and the tick leaves it alone).
   */
  const prepareBeforeCredential: NonNullable<ExternalDeliveryWorkerDependencies["prepareBeforeCredential"]> = async (request) => {
    if (!isFeishuSnapshot(request.frozenSnapshot)) return { ready: false, reason: "not_a_feishu_delivery" };
    const history = await attemptHistory(request.deliveryId);
    const files = await fileContinuationGate(history, request.runtime.bindingAuthority, !!request.auditedRetry);
    if (files === "ready") return { ready: true };
    if (files) {
      log(`pending_review_${files}`, { delivery: request.deliveryId });
      return { ready: false, reason: pendingReview(files) };
    }
    if (!request.reconcileUnknownOutcome && !possiblySent(history)) return { ready: true };
    if (request.auditedRetry) return { ready: true };
    const why = await automaticResend(history, request.runtime.bindingAuthority, now());
    if (why) {
      log(`pending_review_${why}`, { delivery: request.deliveryId });
      return { ready: false, reason: pendingReview(why) };
    }
    return { ready: true };
  };

  const prepareProvider: NonNullable<ExternalDeliveryWorkerDependencies["prepareProvider"]> = async (request) => {
    const snapshot = request.frozenSnapshot;
    if (!isFeishuSnapshot(snapshot)) return { ready: false, reason: "not_a_feishu_delivery" };
    const handle = request.credentialHandle as FeishuCredentialHandle;
    const authority = request.runtime.bindingAuthority;
    const deliveryId = request.deliveryId;
    const history = await attemptHistory(deliveryId);
    const last = history.at(-1)?.record;
    if (last?.body && last.attachments) {
      // ②: the body exists; only its files are left.
      return prepareFileContinuation({
        snapshot, handle, authority, deliveryId, history, record: { ...last, body: last.body, attachments: last.attachments },
        automatic: !request.auditedRetry,
      });
    }
    if (request.reconcileUnknownOutcome || possiblySent(history)) {
      return prepareResend({
        snapshot, handle, authority, deliveryId, history, automatic: !request.auditedRetry,
      });
    }

    // The shape to start from: a fallback an earlier attempt already took is kept (and its uuid); otherwise the
    // level's own shape.
    const previous = lastRecord(history);
    const fallbacksTaken = new Set<FeishuSendFallback>(
      (previous?.shapes ?? []).flatMap((shape) => (shape.fallback ? [shape.fallback] : [])),
    );
    const resumed = previous?.shapes[previous.shapes.length - 1] ?? null;
    let shape: FeishuSendShape;
    let target: string;
    let fallback: FeishuSendFallback | null;
    if (resumed?.fallback) {
      ({ shape, target, fallback } = resumed);
    } else if (snapshot.level === "top_level") {
      shape = "create";
      target = authority.providerConversationId;
      fallback = null;
    } else {
      const root = await threadRoot(snapshot, authority, handle.appSecretRevision);
      if (root.kind === "found") {
        shape = "reply_in_thread";
        target = root.rootMessageId;
        fallback = null;
      } else if (root.kind === "absent") {
        // The Raft root never reached Feishu (posted before the pair): the reply goes to the group, with the notice.
        shape = "create";
        target = authority.providerConversationId;
        fallback = "top_level";
        fallbacksTaken.add("top_level");
      } else {
        return { ready: false, reason: "provider_thread_receipt_unavailable", retryAfterMs: ROOT_PENDING_RETRY_MS };
      }
    }
    if (!validFeishuOpaqueId(target)) return { ready: false, reason: "feishu_target_invalid" };

    // ②: the files uploaded before the attempt starts (private), so the body's notice line counts only those not sent.
    let attachments: FeishuRecordedAttachment[] | undefined;
    let upload: FeishuRecordedUpload | undefined;
    if (snapshot.attachments.length > 0) {
      const prepared = await prepareAttachments({
        snapshot, handle, authority, deliveryId, leaseGeneration: request.leaseGeneration, previous: previous?.attachments,
        priorStateReason: request.priorStateReason,
      });
      if (!prepared.ready) {
        // A preparation still waiting out its last failure did nothing: no line each time the worker looks.
        // A wait is logged once, when it is written; a look that keeps it logs nothing.
        if (!prepared.quiet) log(prepared.reason, { delivery: deliveryId });
        return { ready: false, reason: prepared.reason, retryAfterMs: prepared.retryAfterMs };
      }
      attachments = prepared.entries;
      upload = prepared.upload;
    }
    const sentAttachmentCount = feishuSentAttachmentCount({ attachments });

    const render = (mentionable: ReadonlySet<string>, at: { shape: FeishuSendShape; target: string; fallback: FeishuSendFallback | null }) =>
      renderFeishuSendRequest({ snapshot, deliveryId, mentionableOpenIds: mentionable, ...at, sentAttachmentCount });
    let mentionable = await mentionableOpenIds(db, snapshot, authority, now());
    let current: FeishuSendRequest = render(mentionable, { shape, target, fallback });
    let recordedAt: string | null = resumed && resumed.uuid === current.uuid ? resumed.recordedAt : null;

    /**
     * One wire request. After the limiter's wait and right before the request, the lease must be live and the pair
     * still exactly current (peng #73): otherwise nothing is sent (this request created nothing).
     */
    const send = async (outgoing: FeishuSendRequest, token: string, attempt: ExternalProviderAttemptIdentity): Promise<FeishuSendOutcome> => {
      await takeSendSlot(handle.registrationId);
      if (!(await mayStillSend(deliveryId, attempt, authority, snapshot))) {
        return { kind: "transient_failure", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS, reasonCode: "feishu_send_authority_changed" };
      }
      const answer = await api.sendMessage(token, { path: feishuSendPath(outgoing), body: feishuSendBody(outgoing) });
      return classifyFeishuSendAttempt(answer, {
        shape: outgoing.shape,
        threadRootMessageId: outgoing.shape === "create" ? null : outgoing.target,
        fallbacksTaken: [...fallbacksTaken],
      });
    };

    /**
     * One request, with one fresh token if Feishu refused the cached one (3.3); the token's refusal created nothing,
     * and the second request goes only if the lease is live and the pair still current.
     */
    const sendWithToken = async (outgoing: FeishuSendRequest, attempt: ExternalProviderAttemptIdentity): Promise<FeishuSendOutcome> => {
      const first = await send(outgoing, handle.token, attempt);
      if (first.kind !== "token_invalid") return first;
      tokens.invalidate(handle.registrationId);
      const fresh = await tokens.acquire(handle.registrationId);
      if (fresh.kind !== "token" || fresh.appSecretRevision !== handle.appSecretRevision) {
        return { kind: "transient_failure", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS, reasonCode: "feishu_token_refresh_failed" };
      }
      return send(outgoing, fresh.token, attempt);
    };

    await options.afterPrepareForTests?.(deliveryId);
    const preparation: ExternalProviderPreparation<ExternalDeliveryProviderResult> = {
      ready: true,
      // In the attempt-start transaction: the final mention list (a member who left since preparing is literal
      // text: re-rendered), then the record.
      async requestRecord(executor) {
        const at = now();
        // The pair prepared for is still the current one (a pause, unpair or switch-off since stops it here).
        if (!(await pairStillCurrent(executor, authority))) return { kind: "blocked", reason: "feishu_pair_changed" };
        const confirmed = await mentionableOpenIds(executor, snapshot, authority, at);
        const narrowed = new Set([...mentionable].filter((openId) => confirmed.has(openId)));
        if (narrowed.size !== mentionable.size) {
          mentionable = narrowed;
          current = render(mentionable, { shape: current.shape, target: current.target, fallback: current.fallback });
        }
        const recorded = feishuRecordedShape(current, recordedAt ? new Date(recordedAt) : at);
        recordedAt = recorded.recordedAt;
        return {
          kind: "record",
          providerRequest: {
            schema: FEISHU_PROVIDER_REQUEST_SCHEMA, shapes: [recorded],
            ...(attachments ? { attachments } : {}), ...(attachments && upload ? { upload } : {}),
          },
        };
      },
      async dispatch(attempt) {
        if (!attempt || recordedAt === null) {
          return { kind: "transient_failure", reasonCode: "feishu_request_not_recorded", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS };
        }
        let outcome = await sendWithToken(current, attempt);
        // Feishu said this shape was not created: the next fallback shape, with its own uuid, appended to this
        // attempt's record and committed (lease live, pair current) before it is sent (5.4). Each fallback once:
        // a thread reply may go 230071 → reply without a thread → 230011 / 230019 → the group. An unknown outcome
        // stops the chain where it is.
        for (let step = 0; step < 2 && outcome.kind === "fallback"; step += 1) {
          const fallback = outcome.shape;
          fallbacksTaken.add(fallback);
          const at = fallback === "reply_without_thread"
            ? { shape: "reply" as const, target: current.target, fallback }
            : { shape: "create" as const, target: authority.providerConversationId, fallback };
          // Rendered and recorded together, with the members that may be a real mention now (never one more than
          // before): the record holds this shape's final list and digest (peng #73).
          const next = await appendShape(deliveryId, attempt, authority, async (executor) => {
            const confirmed = await mentionableOpenIds(executor, snapshot, authority, now());
            mentionable = new Set([...mentionable].filter((openId) => confirmed.has(openId)));
            return render(mentionable, at);
          });
          if (!next) {
            log("fallback_not_recorded", { delivery: deliveryId });
            return { kind: "transient_failure", reasonCode: "feishu_fallback_not_recorded", baseDelayMs: FEISHU_TRANSIENT_BASE_DELAY_MS };
          }
          current = next;
          outcome = await sendWithToken(current, attempt);
        }
        if (outcome.kind === "deterministic_failure" && outcome.pauseBinding) {
          const [binding] = await db.select({ serverId: externalChannelBindings.serverId }).from(externalChannelBindings)
            .where(eq(externalChannelBindings.id, authority.bindingId)).limit(1);
          await pausePair(authority, outcome.pauseBinding, binding?.serverId ?? null);
        }
        log(`send_${outcome.kind}`, { delivery: deliveryId, binding: authority.bindingId });
        if (outcome.kind === "accepted" && attachments?.some(feishuAttachmentPending)) {
          // The body is known now: recorded first, so a later attempt sends only the files left (peng #17986).
          const body = { messageId: outcome.providerMessageId, threadId: outcome.providerThreadId };
          const bodyAt = now().getTime();
          if (!(await writeAttachmentEntries(deliveryId, attempt, attachments, body))) {
            return { kind: "outcome_unknown", reasonCode: "feishu_attachment_body_not_recorded" };
          }
          const step = await sendAttachments({
            deliveryId, attempt, authority, snapshot, handle, entries: attachments, place: { shape: current.shape, target: current.target },
            body, reconcile: async () => null,
          });
          return finishFiles({
            deliveryId, attempt, authority, body, entries: attachments, step, reconciled: false,
            followUpDeadline: bodyAt + FILE_FOLLOW_UP_BUDGET_MS, priorAttempts: history.length,
          });
        }
        return workerResult(outcome);
      },
    };
    return preparation;
  };

  /** 5.4 / peng #73: a top-level message accepted is a thread root: the replies waiting for it are settled now. */
  const onAcceptedInTransaction: NonNullable<ExternalDeliveryWorkerDependencies["onAcceptedInTransaction"]> = async (input) => {
    if (!isFeishuSnapshot(input.frozenSnapshot) || input.frozenSnapshot.level !== "top_level" || input.providerThreadId !== null) return;
    const authority = input.frozenSnapshot.bindingAuthority;
    const tx = input.executor as Parameters<typeof findFeishuThreadRootWaiters>[0];
    const waiters = await findFeishuThreadRootWaiters(tx, {
      registrationId: authority.appRegistrationId,
      installId: authority.installId,
      bindingId: authority.bindingId,
      bindingEpoch: authority.bindingEpoch,
      connectionEpoch: authority.connectionEpoch,
      providerRootId: input.providerMessageId,
    });
    for (const waiter of waiters) await settleFeishuThreadRootWait(tx, { waitId: waiter.id, at: input.acceptedAt });
  };

  const workerDependencies: ExternalDeliveryWorkerDependencies = {
    resolveCurrentRuntime,
    leaseCredential,
    isStopped: isWorkersStopped,
    prepareBeforeCredential,
    prepareProvider,
    onAcceptedInTransaction,
    now,
  };

  /**
   * The heads a tick may claim, at most `headsPerTick`, in binding order from where the last tick stopped, wrapping
   * around (a scan position kept across ticks): a pair waiting on its own backoff, or whose head the worker cannot
   * move, never starves another (peng #73):
   * - per binding, only its oldest partition with work among the generations of its current connection: a pair
   *   paused and resumed sends its earlier queue first, and while that head is unresolved (waiting to retry,
   *   marked for review, dead or quarantined) the binding's later messages wait behind it;
   * - not a head whose retry is not due yet, nor one only a person can move (dead, quarantined or marked for
   *   review: an unknown outcome automatic reconciliation may not resend) unless an operator decision for it is
   *   waiting.
   */
  let scanAfter: string | null = null;
  const pendingPartitions = async (range: { after: string | null; upTo: string | null }, limit: number) => {
    if (limit <= 0) return [];
    const result = await db.execute(sql`
      WITH oldest AS (
        SELECT DISTINCT ON (p.binding_id) p.binding_id, p.binding_epoch, p.cursor_position
        FROM ${externalDeliveryPartitions} p
        JOIN ${externalChannelBindings} b ON b.id::text = p.binding_id
        JOIN ${externalAppRegistrations} r ON r.id = b.registration_id AND r.provider = 'feishu'
        JOIN ${externalOutboundDeliveries} head ON head.binding_id = p.binding_id AND head.binding_epoch = p.binding_epoch
          AND head.partition_position = p.cursor_position + 1
        WHERE p.last_enqueued_position > p.cursor_position
          AND (head.render_snapshot #>> '{bindingAuthority,connectionEpoch}') = b.connection_epoch::text
          ${range.after === null ? sql`` : sql`AND p.binding_id > ${range.after}`}
          ${range.upTo === null ? sql`` : sql`AND p.binding_id <= ${range.upTo}`}
        ORDER BY p.binding_id, p.binding_epoch
      )
      SELECT oldest.binding_id AS "bindingId", oldest.binding_epoch AS "bindingEpoch"
      FROM oldest
      JOIN ${externalOutboundDeliveries} d ON d.binding_id = oldest.binding_id AND d.binding_epoch = oldest.binding_epoch
        AND d.partition_position = oldest.cursor_position + 1
      WHERE NOT (d.state = 'retry_wait' AND d.next_attempt_at > ${now().toISOString()}::timestamptz)
        AND ((d.state NOT IN ('dead', 'quarantined') AND coalesce(d.state_reason, '') NOT LIKE ${`%${FEISHU_PENDING_REVIEW}%`}) OR EXISTS (
          SELECT 1 FROM ${externalDeliveryOperatorDecisions} od WHERE od.delivery_id = d.id AND od.consumed_at IS NULL))
      ORDER BY oldest.binding_id
      LIMIT ${limit}
    `);
    return (result as unknown as { rows: Array<{ bindingId: string; bindingEpoch: number }> }).rows;
  };

  const runOnce = async () => {
    const limit = options.headsPerTick ?? HEADS_PER_TICK;
    const first = await pendingPartitions({ after: scanAfter, upTo: null }, limit);
    // Wrapped around: the bindings at and before where the last tick stopped.
    const rest = scanAfter === null ? [] : await pendingPartitions({ after: null, upTo: scanAfter }, limit - first.length);
    const partitions = [...first, ...rest];
    scanAfter = first.length === limit ? first[first.length - 1]!.bindingId : rest.at(-1)?.bindingId ?? null;
    for (const partition of partitions) {
      if (isWorkersStopped()) return;
      const result = await runWorkerOnce({
        db, bindingId: partition.bindingId, bindingEpoch: partition.bindingEpoch, leaseOwner, dependencies: workerDependencies,
      });
      if (result.kind === "authority_blocked" && result.severity !== "retrying") {
        log(`authority_${result.severity}`, { delivery: result.deliveryId });
      }
    }
  };

  const schedule = (delayMs: number) => {
    if (isWorkersStopped()) return;
    timer = setClockTimeout(() => {
      timer = null;
      if (isWorkersStopped() || tick) return;
      tick = runOnce().catch((error: unknown) => {
        options.onError?.(error);
        log("tick_failed", {});
      }).finally(() => {
        tick = null;
        schedule(workerIntervalMs);
      });
    }, delayMs);
    if (timer && typeof timer === "object" && "unref" in timer) (timer as { unref(): void }).unref();
  };

  const stopWorkers = (): Promise<void> => {
    workersStopped = true;
    workersStopPromise ??= (async () => {
      if (timer) clearClockTimeout(timer);
      timer = null;
      await tick?.catch(() => undefined);
    })();
    return workersStopPromise;
  };

  return {
    start() {
      if (started || stopped) return;
      started = true;
      uninstallAdmission = installOrdinaryMessageOutboundRuntime({
        provider: "feishu",
        authorizationResolver,
        // Feishu sends no marker; the outbox requires one per delivery row.
        reconciliationMarkerMinter: ({ deliveryId }) => mintSlackBridgeReconciliationMarker(options.reconciliationKey, deliveryId),
      });
      if (!options.manualTicks && !workersStopped) schedule(0);
    },
    stopWorkers,
    async stop() {
      if (stopped) return;
      stopped = true;
      uninstallAdmission?.();
      uninstallAdmission = null;
      await stopWorkers();
    },
    runOnce,
    isReady: () => started && !stopped && uninstallAdmission !== null,
  };
}
