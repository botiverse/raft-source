/**
 * The Feishu inbound worker (design "飞书 bridge MVP" 4.1, 4.3, 4.4, 6; F4):
 * takes the head of each chat's queue in F3's callback inbox
 * (feishu_ingress_events) and either hands a message or a person's reaction
 * (③) to the shared inbound queue (external_inbound_events, provider
 * `feishu`, payload version 5) or applies a lifecycle event to the pair.
 *
 * One head per chat at a time: a row is taken only when no earlier row of
 * its chat is still queued or processing (a lifecycle event: no earlier
 * lifecycle event, so a message or reaction waiting for a paused pair never
 * holds back the event that resumes it). A message is handed off and the
 * head moves on; ordering, thread-root waits and the commit are the shared
 * worker's from then on (externalInboundWorkerService.ts with
 * feishuInboundSharedEvents.ts), so a reply waiting for its root holds back
 * nothing here.
 *
 * Before anything is written the pair is checked again (4.1): the binding
 * row the event was received for, its Raft channel and chat, the install's
 * connection epoch, an active registration. A new pair, a reinstall or a
 * disconnect discards the event (`binding_changed`), so it never reaches
 * another channel. A paused pair keeps it waiting.
 *
 * No Feishu request is made inside a transaction (Tenny): the only one here,
 * the group read a returning bot needs (bot.added_v1), is made first and its
 * result rechecked in the transaction. Log lines carry a reason code and row
 * ids only: no body, open_id, chat_id, message id, name or token.
 */
import { createHash } from "node:crypto";

import { and, asc, eq, gt, inArray, lt, lte, or, sql } from "drizzle-orm";

import type { Database, DatabaseTransaction } from "../db/index";
import {
  channels,
  externalActorProjections,
  externalAddressabilityProjections,
  externalAppInstalls,
  externalAppRegistrations,
  externalChannelBindings,
  feishuIngressEvents,
  messages,
} from "../db/schema";
import { enqueueExternalInboundEvent } from "./externalInboundWorkerService";
import {
  evaluateFeatureFlag,
  FEISHU_BRIDGE_FEATURE_FLAG_KEY,
  FEISHU_BRIDGE_INBOUND_FILES_FEATURE_FLAG_KEY,
} from "./featureFlagService";
import { commitFeishuLifecycleNotice, feishuPairStateNoticeFlags } from "./feishuBridgeControlPlane";
import {
  decideFeishuInboundSender,
  FEISHU_MENTION_ALL_TEXT,
  feishuInboundAttachmentRefs,
  feishuInboundProviderFileId,
} from "./feishuBridgeInboundRender";
import { FEISHU_INGRESS_RAFT_INTAKE_KEY } from "./feishuBridgeIngress";
import { FEISHU_INGRESS_PAYLOAD_RETENTION_MS } from "./feishuBridgeIngressRetention";
import {
  FEISHU_MESSAGE_RECEIVE_EVENT,
  FEISHU_REACTION_EVENT_TYPES,
  isFeishuOpenId,
  parseFeishuStoredEvent,
  type FeishuMessageReaction,
  type FeishuReceivedMessage,
  type FeishuStoredEvent,
} from "./feishuBridgeEvents";
import type { FeishuChatDetail, FeishuOpenApi } from "./feishuBridgeOpenApi";
import { FEISHU_INBOUND_PAYLOAD_MAX_BYTES, type FeishuBridgeSecretCipher, type FeishuInboundPayloadAad } from "./feishuBridgeSecretCipher";
import type { FeishuTenantTokenCache } from "./feishuBridgeTenantToken";
import type { FeishuNormalizedBody } from "./feishuInboundRenderer";

export const FEISHU_INBOUND_RUNTIME_REVISION = "feishu-inbound.v1";
export const FEISHU_INBOUND_NORMALIZED_SCHEMA = "external-inbound-normalized-event.feishu.v1";
/** ② inbound: a message with files the bridge brings in as Raft attachments (feishu.v1 + providerFileIds). */
export const FEISHU_INBOUND_NORMALIZED_SCHEMA_WITH_FILES = "external-inbound-normalized-event.feishu.v2";
/**
 * ③ Feishu reactions in Raft: the shared queue's reaction payload (the one Slack's reactions use), sealed with
 * payload version 5 like every Feishu event; the shared worker tells it from a message by this name.
 */
export const FEISHU_INBOUND_REACTION_SCHEMA = "external-inbound-normalized-reaction.v1";
/** The reaction payload's bot id when the install has no bot open_id recorded: never a person's open_id (`ou_`). */
const FEISHU_BOT_UNKNOWN = "feishu-bot";
/** 6.2: a sender the bridge has no name for. */
export const FEISHU_UNKNOWN_SENDER_NAME = "飞书用户";
const LEASE_MS = 60_000;
/** 6.4: a normalized body is erased at commit, and at the latest after 24 hours. */
const SHARED_PAYLOAD_TTL_MS = 24 * 60 * 60_000;
const PAUSED_RETRY_MS = 30_000;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 10 * 60_000;
const DISPLAY_NAME_MAX_CHARS = 256;
/** The longest a hand-off waits for the member sync that names its sender (lease: 60 s). */
const MEMBER_SYNC_TIMEOUT_MS = 10_000;
/** A row whose processing keeps failing is retried with backoff this many times, then quarantined (Tenny #72 90634281). */
export const FEISHU_INGRESS_MAX_ATTEMPTS = 8;

type IngressRow = typeof feishuIngressEvents.$inferSelect;
type Notice = typeof messages.$inferSelect;
/** The events kept in their chat's order (a pair lifecycle event is not), as an SQL list. */
const ORDERED_EVENT_TYPES = sql`(${sql.join([FEISHU_MESSAGE_RECEIVE_EVENT, ...FEISHU_REACTION_EVENT_TYPES].map((type) => sql`${type}`), sql`, `)})`;

export interface FeishuInboundWorkerDependencies {
  db: Database;
  cipher: FeishuBridgeSecretCipher;
  environment: "test" | "production";
  leaseOwner: string;
  /** For a returning bot's group read (bot.added_v1); without them such an event waits. */
  api?: FeishuOpenApi | null;
  tokens?: FeishuTenantTokenCache | null;
  now?(): Date;
  /** One line per event that did not hand off or complete: a reason code and row ids, nothing else. */
  log?(line: string): void;
  /** Pair notices this worker committed (bot removed, group disbanded, ...), to show in open clients. */
  onNotices?(notices: readonly Notice[]): Promise<void> | void;
  /**
   * F4b: sync a pair's members (design 6.2), asked for before handing off a message whose sender has no
   * name yet. Bounded by the caller; its failure or timeout never delays or fails the hand-off.
   */
  syncMembers?(bindingId: string): Promise<unknown>;
  /** The longest a hand-off waits for that sync (well under the 60 s lease). */
  memberSyncTimeoutMs?: number;
  /**
   * ② inbound: this process runs the Feishu inbound attachment worker, so a message's images and files are handed
   * off as Raft attachments (providerFileIds), while `feishu_bridge_inbound_files_v0` is on for the server. Without
   * either they keep their placeholders.
   */
  attachments?: boolean;
}

export type FeishuIngressWorkResult =
  | { kind: "empty" }
  | { kind: "handed_off"; ingressEventId: string; inboundEventId: string }
  | { kind: "completed" | "discarded" | "quarantined" | "deferred"; ingressEventId: string; reason: string };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function backoffMs(attempt: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, Math.min(attempt - 1, 16)));
}

/** A name Feishu sent, as stored: trimmed, bounded, null when empty. Cleaned again wherever it is shown. */
function storedName(name: string | null | undefined): string | null {
  const trimmed = (name ?? "").trim();
  if (!trimmed || trimmed === FEISHU_MENTION_ALL_TEXT) return null;
  return Array.from(trimmed).slice(0, DISPLAY_NAME_MAX_CHARS).join("");
}

/**
 * The pair the row was received for, locked FOR SHARE (FOR UPDATE for a
 * lifecycle change) in the order disconnect, unpair, pause and resume take
 * theirs: registration, install, binding. `gone` when any of them moved.
 */
async function lockPair(tx: DatabaseTransaction, row: IngressRow, bindingLock: "share" | "update") {
  const [registration] = await tx.select({ id: externalAppRegistrations.id }).from(externalAppRegistrations).where(and(
    eq(externalAppRegistrations.id, row.registrationId),
    eq(externalAppRegistrations.provider, "feishu"),
    eq(externalAppRegistrations.state, "active"),
  )).for("share").limit(1);
  if (!registration) return { kind: "gone" as const };
  const [install] = await tx.select().from(externalAppInstalls).where(and(
    eq(externalAppInstalls.registrationId, row.registrationId),
    eq(externalAppInstalls.connectionEpoch, row.connectionEpoch),
    inArray(externalAppInstalls.state, ["active", "reauth_required"]),
  )).for("share").limit(1);
  if (!install) return { kind: "gone" as const };
  const [binding] = await tx.select().from(externalChannelBindings).where(and(
    eq(externalChannelBindings.id, row.bindingId),
    eq(externalChannelBindings.registrationId, row.registrationId),
    eq(externalChannelBindings.installId, install.id),
    eq(externalChannelBindings.channelId, row.raftChannelId),
    eq(externalChannelBindings.providerConversationId, row.chatId),
    eq(externalChannelBindings.connectionEpoch, row.connectionEpoch),
    inArray(externalChannelBindings.state, ["active", "paused", "quarantined"]),
  )).for(bindingLock).limit(1);
  if (!binding) return { kind: "gone" as const };
  return { kind: "live" as const, install, binding };
}

/**
 * The external actor for a Feishu open_id in this install (6.1). A name
 * Feishu sent (`mentions[].name`) refreshes only the display name (peng #72
 * ba5e8d73): an existing member's kind and state are the member sync's (F4b).
 * A member first seen here is `unknown` (a mention does not say whether it
 * is a person or a bot), named `飞书用户` until a name arrives.
 */
export async function upsertFeishuActor(tx: DatabaseTransaction, input: {
  registrationId: string;
  installId: string;
  tenantKey: string;
  openId: string;
  name: string | null;
  at: Date;
}): Promise<{ id: string; projectionRevision: number }> {
  const identity = and(
    eq(externalActorProjections.provider, "feishu"),
    eq(externalActorProjections.appRegistrationId, input.registrationId),
    eq(externalActorProjections.installId, input.installId),
    eq(externalActorProjections.workspaceId, input.tenantKey),
    eq(externalActorProjections.externalActorId, input.openId),
  );
  await tx.insert(externalActorProjections).values({
    provider: "feishu",
    appRegistrationId: input.registrationId,
    installId: input.installId,
    workspaceId: input.tenantKey,
    externalActorId: input.openId,
    identityKind: "provider_actor",
    displayName: input.name ?? FEISHU_UNKNOWN_SENDER_NAME,
    handles: [],
    actorKind: "unknown",
    projectionRevision: 1,
    observedAt: input.at,
    createdAt: input.at,
    updatedAt: input.at,
  }).onConflictDoNothing();
  const [actor] = await tx.select().from(externalActorProjections).where(identity).for("update").limit(1);
  if (!actor) throw new Error("Feishu external actor was not written");
  if (input.name && actor.displayName !== input.name) {
    const [updated] = await tx.update(externalActorProjections).set({
      displayName: input.name,
      projectionRevision: actor.projectionRevision + 1,
      observedAt: input.at,
      updatedAt: input.at,
    }).where(eq(externalActorProjections.id, actor.id)).returning();
    return { id: updated!.id, projectionRevision: updated!.projectionRevision };
  }
  return { id: actor.id, projectionRevision: actor.projectionRevision };
}

export function createFeishuInboundWorker(dependencies: FeishuInboundWorkerDependencies) {
  const { db, cipher } = dependencies;
  const now = () => dependencies.now?.() ?? new Date();
  const log = (reason: string, row: Pick<IngressRow, "id" | "registrationId">) => dependencies.log?.(
    `[feishu-bridge] inbound ${reason} registration=${row.registrationId} ingress_event=${row.id}`,
  );

  /** Take the oldest eligible chat head, leased to this worker. */
  const claim = (at: Date) => db.transaction(async (tx) => {
    const [head] = await tx.select().from(feishuIngressEvents).where(and(
      or(
        and(eq(feishuIngressEvents.state, "queued"), lte(feishuIngressEvents.nextAttemptAt, at)),
        and(eq(feishuIngressEvents.state, "processing"), lt(feishuIngressEvents.leaseExpiresAt, at)),
      ),
      // The chat's head. A message or a reaction waits for every earlier row of its chat; a lifecycle event only
      // for earlier lifecycle events: a message or reaction held back by a paused pair must not hold back the
      // event that resumes the pair (the bot added back).
      sql`NOT EXISTS (
        SELECT 1 FROM feishu_ingress_events earlier
        WHERE earlier.partition_id = ${feishuIngressEvents.partitionId}
          AND earlier.state IN ('queued', 'processing')
          AND earlier.position < ${feishuIngressEvents.position}
          AND (${feishuIngressEvents.eventType} IN ${ORDERED_EVENT_TYPES} OR earlier.event_type NOT IN ${ORDERED_EVENT_TYPES})
      )`,
    )).orderBy(asc(feishuIngressEvents.nextAttemptAt), asc(feishuIngressEvents.receivedAt), asc(feishuIngressEvents.id))
      .for("update", { skipLocked: true }).limit(1);
    if (!head) return null;
    const [claimed] = await tx.update(feishuIngressEvents).set({
      state: "processing",
      leaseOwner: dependencies.leaseOwner,
      leaseExpiresAt: new Date(at.getTime() + LEASE_MS),
      leaseGeneration: head.leaseGeneration + 1,
      attemptCount: head.attemptCount + 1,
      updatedAt: at,
    }).where(eq(feishuIngressEvents.id, head.id)).returning();
    return claimed ?? null;
  });

  /** The claimed row, locked, while this worker's lease still holds; null once it does not. */
  const lockedClaim = async (tx: DatabaseTransaction, claimed: IngressRow, at: Date): Promise<IngressRow | null> => {
    const [row] = await tx.select().from(feishuIngressEvents).where(and(
      eq(feishuIngressEvents.id, claimed.id),
      eq(feishuIngressEvents.state, "processing"),
      eq(feishuIngressEvents.leaseOwner, dependencies.leaseOwner),
      eq(feishuIngressEvents.leaseGeneration, claimed.leaseGeneration),
    )).for("update").limit(1);
    if (!row || !row.leaseExpiresAt || row.leaseExpiresAt.getTime() <= at.getTime()) return null;
    return row;
  };

  /** End the row: its body erased (a quarantined row keeps it sealed, 2.4), the head moves on. */
  const finish = async (
    tx: DatabaseTransaction,
    row: IngressRow,
    state: "handed_off" | "completed" | "discarded" | "quarantined",
    reason: string | null,
    at: Date,
    extra: { materializedInboundEventId?: string; bindingEpoch?: number } = {},
  ) => {
    await tx.update(feishuIngressEvents).set({
      state,
      outcomeReason: reason,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: at,
      ...(state === "quarantined"
        ? { quarantinedAt: at }
        : { encryptedPayload: null, envelopeKeyId: null }),
      ...extra,
    }).where(eq(feishuIngressEvents.id, row.id));
  };

  /**
   * Back to the queue, tried again after `delayMs`; later rows of the chat wait behind it. An ordinary wait
   * (`resetAttempts`: a paused pair, the launch switch off, a key not here yet) restarts the failure count,
   * so the cap counts only consecutive failures (Tenny #72).
   */
  const defer = async (tx: DatabaseTransaction, row: IngressRow, reason: string, delayMs: number, at: Date, resetAttempts = false) => {
    await tx.update(feishuIngressEvents).set({
      state: "queued",
      outcomeReason: reason,
      ...(resetAttempts ? { attemptCount: 0 } : {}),
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: new Date(at.getTime() + delayMs),
      updatedAt: at,
    }).where(eq(feishuIngressEvents.id, row.id));
  };

  /**
   * One settle transaction over the claimed row; null when the lease was lost. The registration row is
   * held FOR SHARE before the inbox row, the order disconnect takes them in (registration, then the
   * registration's inbox rows), so the two never wait on each other in a cycle.
   */
  const settle = <T>(claimed: IngressRow, run: (tx: DatabaseTransaction, row: IngressRow, at: Date) => Promise<T>) => {
    const at = now();
    return db.transaction(async (tx) => {
      await tx.select({ id: externalAppRegistrations.id }).from(externalAppRegistrations)
        .where(eq(externalAppRegistrations.id, claimed.registrationId)).for("share").limit(1);
      const row = await lockedClaim(tx, claimed, at);
      return row ? run(tx, row, at) : null;
    });
  };

  const ended = (
    claimed: IngressRow,
    kind: "completed" | "discarded" | "quarantined" | "deferred",
    reason: string,
  ): FeishuIngressWorkResult => {
    if (kind !== "completed") log(reason, claimed);
    return { kind, ingressEventId: claimed.id, reason };
  };

  /**
   * F4b (design 6.2): a sender this install has no name for gets one first, from the group's member list,
   * when a sync of this pair is due (at most one per 30 minutes across replicas). Never longer than
   * memberSyncTimeoutMs, never a failure of the hand-off (Tenny #72): the message goes on with the names
   * it has.
   */
  const nameSender = async (claimed: IngressRow, message: FeishuReceivedMessage) => {
    if (!dependencies.syncMembers || !isFeishuOpenId(message.sender.openId)) return;
    const [known] = await db.select({ actorKind: externalActorProjections.actorKind }).from(externalActorProjections)
      .innerJoin(externalAppInstalls, eq(externalAppInstalls.id, sql`${externalActorProjections.installId}::uuid`))
      .where(and(
        eq(externalActorProjections.provider, "feishu"),
        eq(externalActorProjections.appRegistrationId, claimed.registrationId),
        eq(externalAppInstalls.registrationId, claimed.registrationId),
        eq(externalAppInstalls.connectionEpoch, claimed.connectionEpoch),
        eq(externalActorProjections.workspaceId, externalAppInstalls.providerAuthorityId),
        eq(externalActorProjections.externalActorId, message.sender.openId),
      )).limit(1);
    if (known && known.actorKind !== "unknown") return;
    await syncMembersBounded(claimed);
  };

  /** The pair's member sync, waited for at most memberSyncTimeoutMs; its failure is logged, never thrown. */
  const syncMembersBounded = async (claimed: IngressRow) => {
    if (!dependencies.syncMembers) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        dependencies.syncMembers(claimed.bindingId),
        new Promise((resolve) => { timer = setTimeout(resolve, dependencies.memberSyncTimeoutMs ?? MEMBER_SYNC_TIMEOUT_MS); }),
      ]);
    } catch {
      log("member_sync_failed", claimed);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  /**
   * ③: a reaction is shown as by a member of this pair (an active external actor with this pair's addressability,
   * as the member sync writes them). A reactor without one is looked up first, by the same bounded member sync a
   * sender without a name gets; one still without it waits in the shared queue (`reaction_commit_blocked`) until a
   * later sync lists them, without holding back the chat.
   */
  const addressReactor = async (claimed: IngressRow, openId: string) => {
    if (!dependencies.syncMembers) return;
    const [known] = await db.select({ id: externalAddressabilityProjections.id }).from(externalAddressabilityProjections)
      .innerJoin(externalActorProjections, eq(externalActorProjections.id, externalAddressabilityProjections.projectionId))
      .innerJoin(externalChannelBindings, and(
        eq(externalChannelBindings.id, claimed.bindingId),
        sql`${externalAddressabilityProjections.bindingId} = ${externalChannelBindings.id}::text`,
        eq(externalAddressabilityProjections.bindingEpoch, externalChannelBindings.bindingEpoch),
        eq(externalAddressabilityProjections.connectionEpoch, externalChannelBindings.connectionEpoch),
      ))
      .where(and(
        eq(externalActorProjections.provider, "feishu"),
        eq(externalActorProjections.appRegistrationId, claimed.registrationId),
        eq(externalActorProjections.externalActorId, openId),
        eq(externalActorProjections.state, "active"),
        eq(externalActorProjections.deactivated, false),
        eq(externalAddressabilityProjections.provider, "feishu"),
        eq(externalAddressabilityProjections.conversationId, claimed.chatId),
        eq(externalAddressabilityProjections.state, "active"),
        // A listing still current (its 35-minute expiry): an older one is refreshed first (peng #18216).
        gt(externalAddressabilityProjections.expiresAt, now()),
      )).limit(1);
    if (known) return;
    await syncMembersBounded(claimed);
  };

  /** The shared queue's frozen authority for a row: the pair's current generation (4.1). */
  const sharedAuthority = (
    row: IngressRow,
    install: typeof externalAppInstalls.$inferSelect,
    binding: typeof externalChannelBindings.$inferSelect,
  ) => ({
    runtimeRevision: FEISHU_INBOUND_RUNTIME_REVISION,
    provider: "feishu",
    environment: dependencies.environment,
    appRegistrationId: row.registrationId,
    installId: install.id,
    workspaceId: install.providerAuthorityId,
    providerAuthorityId: install.providerAuthorityId,
    providerConversationId: row.chatId,
    bindingId: binding.id,
    bindingEpoch: binding.bindingEpoch,
    connectionEpoch: row.connectionEpoch,
    raftChannelId: row.raftChannelId,
    privacyClass: binding.privacyClass,
  } as const);

  /**
   * ③: hand a person's reaction to the shared queue, where it is applied to the Raft message the reacted-to
   * Feishu message is linked to (applyExternalReactionObservation, as Slack's are). Its identity there is Feishu's
   * event id; its order per person, message and sticker is Feishu's action_time.
   */
  const handOffReaction = async (claimed: IngressRow, eventId: string, reaction: FeishuMessageReaction): Promise<FeishuIngressWorkResult> => {
    if (isFeishuOpenId(reaction.operatorOpenId)) await addressReactor(claimed, reaction.operatorOpenId);
    const outcome = await settle(claimed, async (tx, row, at) => {
      const pair = await lockPair(tx, row, "share");
      if (pair.kind === "gone") {
        await finish(tx, row, "discarded", "binding_changed", at);
        return ended(claimed, "discarded", "binding_changed");
      }
      const { install, binding } = pair;
      if (binding.state !== "active") {
        await defer(tx, row, "pair_paused", PAUSED_RETRY_MS, at, true);
        return ended(claimed, "deferred", "pair_paused");
      }
      if (!(await evaluateFeatureFlag({ key: FEISHU_BRIDGE_FEATURE_FLAG_KEY, serverId: binding.serverId }, tx)).enabled) {
        await defer(tx, row, "launch_disabled", PAUSED_RETRY_MS, at, true);
        return ended(claimed, "deferred", "launch_disabled");
      }
      // The callback kept a person's reactions only; the bot's own open_id is never shown as one.
      if (reaction.operatorType !== "user" || !isFeishuOpenId(reaction.operatorOpenId) || reaction.operatorOpenId === install.botUserId) {
        await finish(tx, row, "discarded", "reaction_not_by_person", at);
        return ended(claimed, "discarded", "reaction_not_by_person");
      }
      const plaintext = JSON.stringify({
        schema: FEISHU_INBOUND_REACTION_SCHEMA,
        operation: reaction.operation,
        providerMessageId: reaction.messageId,
        externalActorId: reaction.operatorOpenId,
        providerReactionKey: reaction.emojiType,
        eventOccurredAt: new Date(reaction.actionTimeMs).toISOString(),
        eventSequence: reaction.actionTimeMs,
        botUserId: install.botUserId || FEISHU_BOT_UNKNOWN,
      });
      const authority = sharedAuthority(row, install, binding);
      const aad: FeishuInboundPayloadAad = {
        purpose: "external-inbound-normalized-event",
        aadVersion: 1,
        schemaVersion: 5,
        ...authority,
        providerEventId: eventId,
      };
      const sealed = cipher.sealInboundPayload(aad, plaintext);
      const { event } = await enqueueExternalInboundEvent({
        db: tx,
        authority,
        providerEventId: eventId,
        normalizedPayloadDigest: sha256Hex(plaintext),
        encryptedPayload: sealed.encryptedPayload,
        envelopeKeyId: sealed.envelopeKeyId,
        payloadSchemaVersion: 5,
        payloadExpiresAt: new Date(Math.min(at.getTime() + SHARED_PAYLOAD_TTL_MS, row.receivedAt.getTime() + FEISHU_INGRESS_PAYLOAD_RETENTION_MS)),
        receivedAt: row.receivedAt,
      });
      await finish(tx, row, "handed_off", null, at, { materializedInboundEventId: event.id, bindingEpoch: binding.bindingEpoch });
      return { kind: "handed_off" as const, ingressEventId: row.id, inboundEventId: event.id };
    }).catch(async (error: unknown) => {
      if (error instanceof Error && error.message === "External inbound provider event identity conflicts with frozen admission") {
        return settle(claimed, async (tx, row, at) => {
          await finish(tx, row, "quarantined", "shared_event_conflict", at);
          return ended(claimed, "quarantined", "shared_event_conflict");
        });
      }
      throw error;
    });
    return outcome ?? { kind: "deferred", ingressEventId: claimed.id, reason: "lease_lost" };
  };

  /** 4.1 + 4.3: hand a received message to the shared queue. */
  const handOff = async (claimed: IngressRow, message: FeishuReceivedMessage, intakeAudience: "private" | "channel" | null): Promise<FeishuIngressWorkResult> => {
    await nameSender(claimed, message);
    const outcome = await settle(claimed, async (tx, row, at) => {
      const pair = await lockPair(tx, row, "share");
      if (pair.kind === "gone") {
        await finish(tx, row, "discarded", "binding_changed", at);
        return ended(claimed, "discarded", "binding_changed");
      }
      const { install, binding } = pair;
      if (binding.state !== "active") {
        await defer(tx, row, "pair_paused", PAUSED_RETRY_MS, at, true);
        return ended(claimed, "deferred", "pair_paused");
      }
      if (!(await evaluateFeatureFlag({ key: FEISHU_BRIDGE_FEATURE_FLAG_KEY, serverId: binding.serverId }, tx)).enabled) {
        await defer(tx, row, "launch_disabled", PAUSED_RETRY_MS, at, true);
        return ended(claimed, "deferred", "launch_disabled");
      }
      const tenantKey = install.providerAuthorityId;
      const sender = decideFeishuInboundSender(message, { tenantKey, botOpenId: install.botUserId ?? "" });
      if (!sender.accept) {
        await finish(tx, row, "discarded", sender.reason, at);
        return ended(claimed, "discarded", sender.reason);
      }
      // 6.2: names Feishu sent with the message refresh the members they name (this tenant's only), and the
      // sender is written; all in one stable order (open_id), the member sync's, so two writers of shared
      // actor rows never lock them in a cycle (peng #72 3ab6bce8).
      const named = new Map<string, string | null>();
      for (const mention of message.mentions) {
        if (!isFeishuOpenId(mention.openId) || mention.openId === install.botUserId) continue;
        if (mention.tenantKey !== null && mention.tenantKey !== tenantKey) continue;
        const name = storedName(mention.name);
        if (name) named.set(mention.openId, name);
      }
      if (!named.has(message.sender.openId!)) named.set(message.sender.openId!, null);
      let actor: { id: string; projectionRevision: number } | null = null;
      for (const openId of [...named.keys()].sort()) {
        const written = await upsertFeishuActor(tx, { registrationId: row.registrationId, installId: install.id, tenantKey, openId, name: named.get(openId) ?? null, at });
        if (openId === message.sender.openId) actor = written;
      }
      if (!actor) throw new Error("Feishu sender actor was not written");
      // ② inbound: the files that become Raft attachments (at most 10, in order). The body lists their keys so the
      // renderer drops exactly their placeholders; the adapter later downloads only what this event listed. Only
      // with `feishu_bridge_inbound_files_v0` on for the server: a replica of the release before cannot read
      // feishu.v2, so the switch is turned on once every replica runs this one (operations doc 4.5).
      const files = dependencies.attachments
        && (await evaluateFeatureFlag({ key: FEISHU_BRIDGE_INBOUND_FILES_FEATURE_FLAG_KEY, serverId: binding.serverId }, tx)).enabled
        ? feishuInboundAttachmentRefs(message, { messageId: message.messageId })
        : [];
      const body: FeishuNormalizedBody = {
        messageType: message.messageType,
        content: message.content,
        mentions: message.mentions.map((mention) => ({ key: mention.key, openId: mention.openId, name: mention.name })),
        ...(files.length > 0 ? { attachmentKeys: files.map((file) => file.key) } : {}),
      };
      // The Raft channel's audience when the message was handed off: a reply committed late, top-level, is
      // not put before a wider audience than it was received for (peng #72 95785420).
      const [raftChannel] = await tx.select({ type: channels.type }).from(channels).where(eq(channels.id, row.raftChannelId)).limit(1);
      const createdMs = Number(message.createTimeMs);
      const plaintext = JSON.stringify({
        schema: files.length > 0 ? FEISHU_INBOUND_NORMALIZED_SCHEMA_WITH_FILES : FEISHU_INBOUND_NORMALIZED_SCHEMA,
        projectionId: actor.id,
        actorProjectionRevision: actor.projectionRevision,
        externalActorId: message.sender.openId,
        providerMessageId: message.messageId,
        providerThreadId: message.rootId,
        content: JSON.stringify(body),
        createdAt: new Date(Number.isSafeInteger(createdMs) && createdMs > 0 ? createdMs : row.receivedAt.getTime()).toISOString(),
        // The audience when F3 accepted the callback (sealed with it), narrowed by the channel now: private
        // if it was private then or is now. A row stored before F3 recorded it is `unknown` (peng #72).
        raftAudience: intakeAudience === "private" || raftChannel?.type === "private" ? "private" : intakeAudience ?? "unknown",
        ...(files.length > 0 ? { providerFileIds: files.map((file) => feishuInboundProviderFileId(message.messageId, file)) } : {}),
      });
      // The pair's current generation: a pause and resume of the same pair since receipt is not a pair change (4.1).
      const authority = sharedAuthority(row, install, binding);
      const aad: FeishuInboundPayloadAad = {
        purpose: "external-inbound-normalized-event",
        aadVersion: 1,
        schemaVersion: 5,
        ...authority,
        providerEventId: message.messageId,
      };
      // The body is Feishu's content JSON inside the normalized JSON: an over-long one (quotes and backslashes
      // escape twice) cannot be sealed. Known now, so ended now, never retried (Tenny #72 90634281).
      if (Buffer.byteLength(plaintext, "utf8") > FEISHU_INBOUND_PAYLOAD_MAX_BYTES) {
        await finish(tx, row, "quarantined", "payload_too_large", at);
        return ended(claimed, "quarantined", "payload_too_large");
      }
      const sealed = cipher.sealInboundPayload(aad, plaintext);
      const { event } = await enqueueExternalInboundEvent({
        db: tx,
        authority,
        providerEventId: message.messageId,
        normalizedPayloadDigest: sha256Hex(plaintext),
        encryptedPayload: sealed.encryptedPayload,
        envelopeKeyId: sealed.envelopeKeyId,
        payloadSchemaVersion: 5,
        // 6.4: at most 24 hours in the shared queue, and never past 30 days from first receipt (peng #72).
        payloadExpiresAt: new Date(Math.min(at.getTime() + SHARED_PAYLOAD_TTL_MS, row.receivedAt.getTime() + FEISHU_INGRESS_PAYLOAD_RETENTION_MS)),
        receivedAt: row.receivedAt,
      });
      await finish(tx, row, "handed_off", null, at, { materializedInboundEventId: event.id, bindingEpoch: binding.bindingEpoch });
      return { kind: "handed_off" as const, ingressEventId: row.id, inboundEventId: event.id };
    }).catch(async (error: unknown) => {
      // A shared row for this message that does not match (it cannot be written twice differently): kept for an operator.
      if (error instanceof Error && error.message === "External inbound provider event identity conflicts with frozen admission") {
        return settle(claimed, async (tx, row, at) => {
          await finish(tx, row, "quarantined", "shared_event_conflict", at);
          return ended(claimed, "quarantined", "shared_event_conflict");
        });
      }
      throw error;
    });
    return outcome ?? { kind: "deferred", ingressEventId: claimed.id, reason: "lease_lost" };
  };

  /** 4.4: what a lifecycle event does to the pair, and the notice it posts. */
  const lifecycle = async (claimed: IngressRow, event: Exclude<FeishuStoredEvent, { kind: "message_received" | "reaction" | "unsupported" }>) => {
    // bot.added_v1 resumes only a pair the bot's removal paused, after reading the group (outside any transaction).
    let chat: FeishuChatDetail | null = null;
    if (event.kind === "bot_added") {
      const [binding] = await db.select({ state: externalChannelBindings.state, stateReason: externalChannelBindings.stateReason })
        .from(externalChannelBindings).where(eq(externalChannelBindings.id, claimed.bindingId)).limit(1);
      if (binding?.state === "paused" && binding.stateReason === "provider_bot_removed") {
        const read = await readChat(claimed);
        if (read.kind === "retry") {
          const outcome = await settle(claimed, async (tx, row, at) => {
            await defer(tx, row, read.reason, backoffMs(row.attemptCount), at);
            return ended(claimed, "deferred", read.reason);
          });
          return outcome ?? { kind: "deferred" as const, ingressEventId: claimed.id, reason: "lease_lost" };
        }
        chat = read.kind === "chat" ? read.chat : null;
      }
    }
    const flagsServer = await db.select({ serverId: externalChannelBindings.serverId }).from(externalChannelBindings)
      .where(eq(externalChannelBindings.id, claimed.bindingId)).limit(1);
    const flags = flagsServer[0] ? await feishuPairStateNoticeFlags(flagsServer[0].serverId) : { countsUnread: false, quietForPeople: false };
    const notices: Notice[] = [];
    const outcome = await settle(claimed, async (tx, row, at) => {
      const pair = await lockPair(tx, row, "update");
      if (pair.kind === "gone") {
        await finish(tx, row, "discarded", "binding_changed", at);
        return ended(claimed, "discarded", "binding_changed");
      }
      const { binding } = pair;
      const change = (() => {
        switch (event.kind) {
          case "bot_deleted":
            // A pair someone paused stays paused for their reason; the bot coming back must not resume it.
            return binding.state === "active" ? { state: "paused" as const, stateReason: "provider_bot_removed", text: FEISHU_BOT_REMOVED_NOTICE } : null;
          case "chat_disbanded":
            return binding.stateReason === "provider_channel_deleted"
              ? null
              : { state: "paused" as const, stateReason: "provider_channel_deleted", text: FEISHU_CHAT_DISBANDED_NOTICE };
          case "bot_added":
            // Only the bot's own removal is undone, for the same install, channel and group, and only while the
            // install is active, as a manual resume requires (peng #72 ba5e8d73): not reauth_required.
            if (binding.state !== "paused" || binding.stateReason !== "provider_bot_removed" || !chat || chat.chatId !== row.chatId
              || pair.install.state !== "active") return null;
            return chat.external
              ? { state: "paused" as const, stateReason: "provider_conversation_external", text: FEISHU_CHAT_EXTERNAL_NOTICE }
              : { state: "active" as const, stateReason: null, privacyClass: chat.chatType, text: FEISHU_BOT_RESTORED_NOTICE };
        }
      })();
      if (change && change.state === "active"
        && !(await evaluateFeatureFlag({ key: FEISHU_BRIDGE_FEATURE_FLAG_KEY, serverId: binding.serverId }, tx)).enabled) {
        await finish(tx, row, "completed", "launch_disabled", at);
        return ended(claimed, "completed", "launch_disabled");
      }
      if (!change) {
        await finish(tx, row, "completed", "no_pair_change", at);
        return ended(claimed, "completed", "no_pair_change");
      }
      const nextEpoch = binding.bindingEpoch + 1;
      await tx.update(externalChannelBindings).set({
        state: change.state,
        stateReason: change.stateReason,
        ...("privacyClass" in change ? { privacyClass: change.privacyClass } : {}),
        bindingEpoch: nextEpoch,
        updatedAt: at,
      }).where(eq(externalChannelBindings.id, binding.id));
      notices.push(await commitFeishuLifecycleNotice(tx, {
        channelId: binding.channelId,
        text: change.text,
        ...flags,
        randomId: `feishu-pairing:${binding.id}:${nextEpoch}`,
      }));
      await finish(tx, row, "completed", change.stateReason ?? "pair_resumed", at);
      return ended(claimed, "completed", change.stateReason ?? "pair_resumed");
    });
    if (notices.length > 0 && dependencies.onNotices) {
      try {
        await dependencies.onNotices(notices);
      } catch {
        // Durable already; showing it in open clients is best effort.
        log("notice_broadcast_failed", claimed);
      }
    }
    return outcome ?? { kind: "deferred" as const, ingressEventId: claimed.id, reason: "lease_lost" };
  };

  /** GET chats/:id with a fresh token when Feishu refused the cached one. */
  const readChat = async (row: IngressRow): Promise<
    | { kind: "chat"; chat: FeishuChatDetail }
    | { kind: "unreadable" }
    | { kind: "retry"; reason: string }
  > => {
    const { api, tokens } = dependencies;
    if (!api || !tokens) return { kind: "retry", reason: "feishu_api_unconfigured" };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await tokens.acquire(row.registrationId);
      if (token.kind !== "token") {
        return token.kind === "unavailable" || token.kind === "credentials_changed"
          ? { kind: "retry", reason: "feishu_token_unavailable" }
          : { kind: "unreadable" };
      }
      const result = await api.getChat(token.token, row.chatId);
      if (result.ok) return { kind: "chat", chat: result.value };
      if (result.kind === "token_invalid" && attempt === 0) {
        tokens.invalidate(row.registrationId);
        continue;
      }
      return result.kind === "refused" ? { kind: "unreadable" } : { kind: "retry", reason: "feishu_chat_unavailable" };
    }
    return { kind: "retry", reason: "feishu_chat_unavailable" };
  };

  /**
   * One chat head: claimed, opened, then handed off, applied, deferred or ended. A failure while doing so
   * (Tenny #72 90634281) is logged with the row id and the error's class name, and the row goes back with
   * backoff; after FEISHU_INGRESS_MAX_ATTEMPTS claims it is quarantined (`handoff_failed`) so its chat moves on.
   */
  const processOnce = async (): Promise<FeishuIngressWorkResult> => {
    const claimed = await claim(now());
    if (!claimed) return { kind: "empty" };
    try {
      return await processClaimed(claimed);
    } catch (error) {
      dependencies.log?.(`[feishu-bridge] inbound handoff_error ${error instanceof Error ? error.name : "error"} registration=${claimed.registrationId} ingress_event=${claimed.id}`);
      const outcome = await settle(claimed, async (tx, row, at) => {
        if (row.attemptCount >= FEISHU_INGRESS_MAX_ATTEMPTS) {
          await finish(tx, row, "quarantined", "handoff_failed", at);
          return ended(claimed, "quarantined", "handoff_failed");
        }
        await defer(tx, row, "handoff_failed_retry", backoffMs(row.attemptCount), at);
        return ended(claimed, "deferred", "handoff_failed_retry");
      }).catch(() => null);
      return outcome ?? { kind: "deferred", ingressEventId: claimed.id, reason: "handoff_failed_retry" };
    }
  };

  const processClaimed = async (claimed: IngressRow): Promise<FeishuIngressWorkResult> => {
    // 6.4: a payload is kept at most 30 days from first receipt, however long it waited (peng #72 ba5e8d73).
    if (claimed.receivedAt.getTime() + FEISHU_INGRESS_PAYLOAD_RETENTION_MS <= now().getTime()) {
      const outcome = await settle(claimed, async (tx, row, at) => {
        await finish(tx, row, "discarded", "payload_retention_expired", at);
        return ended(claimed, "discarded", "payload_retention_expired");
      });
      return outcome ?? { kind: "deferred", ingressEventId: claimed.id, reason: "lease_lost" };
    }
    // A key this replica does not hold yet (a rotation in progress) is waited for, never ended (Tenny #72 90634281).
    if (claimed.envelopeKeyId && !cipher.holdsEnvelopeKey(claimed.envelopeKeyId)) {
      const outcome = await settle(claimed, async (tx, row, at) => {
        await defer(tx, row, "payload_key_unavailable", PAUSED_RETRY_MS, at, true);
        return ended(claimed, "deferred", "payload_key_unavailable");
      });
      return outcome ?? { kind: "deferred", ingressEventId: claimed.id, reason: "lease_lost" };
    }
    const plaintext = claimed.encryptedPayload && claimed.envelopeKeyId
      ? cipher.openIngressPayload({ registrationId: claimed.registrationId, eventId: claimed.eventId },
        { encryptedPayload: claimed.encryptedPayload, envelopeKeyId: claimed.envelopeKeyId })
      : null;
    let json: unknown = null;
    if (plaintext !== null) {
      try {
        json = JSON.parse(plaintext);
      } catch {
        json = null;
      }
    }
    const event = json === null ? null : parseFeishuStoredEvent(json);
    // Tenny #72 0f23d968: a row that does not open or does not parse is ended (kept sealed for 30 days), never retried.
    const unusable = plaintext === null ? "payload_unreadable"
      : !event || event.kind === "unsupported" || event.header.eventType !== claimed.eventType ? "payload_invalid"
      : event.kind === "message_received" && (event.message.messageId !== claimed.providerMessageId || event.message.chatId !== claimed.chatId) ? "payload_invalid"
      // A reaction names no chat: the callback stored it under the chat of the message it is on.
      : event.kind === "reaction" && claimed.providerMessageId !== null ? "payload_invalid"
      : event.kind !== "message_received" && event.kind !== "reaction" && event.chat.chatId !== claimed.chatId ? "payload_invalid"
      : null;
    if (unusable || !event || event.kind === "unsupported") {
      const reason = unusable ?? "payload_invalid";
      const outcome = await settle(claimed, async (tx, row, at) => {
        await finish(tx, row, "quarantined", reason, at);
        return ended(claimed, "quarantined", reason);
      });
      return outcome ?? { kind: "deferred", ingressEventId: claimed.id, reason: "lease_lost" };
    }
    const intake = json && typeof json === "object" ? (json as Record<string, unknown>)[FEISHU_INGRESS_RAFT_INTAKE_KEY] : null;
    const intakeAudience = intake && typeof intake === "object" && ["private", "channel"].includes((intake as { raft_audience?: unknown }).raft_audience as string)
      ? (intake as { raft_audience: "private" | "channel" }).raft_audience
      : null;
    if (event.kind === "message_received") return handOff(claimed, event.message, intakeAudience);
    if (event.kind === "reaction") return handOffReaction(claimed, event.header.eventId, event.reaction);
    return lifecycle(claimed, event);
  };

  return { processOnce };
}

/** 4.4 notices (1.1 step 4: every pair state change is posted in the Raft channel). */
export const FEISHU_BOT_REMOVED_NOTICE = "The Raft bot was removed from the paired Feishu group: syncing with this channel is paused until the bot is added back.";
export const FEISHU_BOT_RESTORED_NOTICE = "The Raft bot was added back to the paired Feishu group: syncing with this channel has resumed.";
export const FEISHU_CHAT_DISBANDED_NOTICE = "The paired Feishu group was disbanded: syncing with this channel is paused. Pair this channel with another group, or remove the pairing.";
export const FEISHU_CHAT_EXTERNAL_NOTICE = "The paired Feishu group is now an external group: syncing with this channel is paused. An admin can resume it once the group is internal again.";
