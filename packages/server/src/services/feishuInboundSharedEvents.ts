/**
 * What the shared inbound worker (externalInboundWorkerService.ts) does
 * differently for a Feishu event (design "飞书 bridge MVP" 4.1, 4.3; 0-A2;
 * peng #botiverse-raft-IM-bridge:#71, #72). Static, like the renderer table:
 * a Feishu row is handled by these rules whatever runtime claims it.
 *
 * - Order. Within one pair's chat, events commit in the order they were
 *   handed off; a reply waiting for its thread root holds back nobody, not
 *   even later replies to the same root, and neither does a reaction waiting
 *   for the message it is on or for its reactor (feishuOrderedHead).
 * - Pair. A Feishu event commits only into the pair it was handed off for:
 *   the same binding row, Raft channel, chat, privacy class and install
 *   connection epoch, with the registration and install still active. A pause (and its resume,
 *   which moves the binding epoch) keeps the event waiting; a new pair, a
 *   reinstall or a disconnect ends it (`binding_changed`), so it never lands
 *   in another channel (lockFeishuInboundPair, endFeishuSharedEventForPairChange).
 * - Thread root. A reply whose root is not linked yet registers a wait in the
 *   transaction that holds its own shared event's row lock, and goes back to
 *   the queue with FEISHU_THREAD_ROOT_WAITING; it is claimable again once the
 *   wait is decided (the root's commit settles it) or its 10-minute deadline
 *   has passed. Its commit settles the wait once more and follows the result:
 *   `root_linked` into the thread, `timed_out` top-level with the notice; and
 *   marks it delivered in the same commit (decideFeishuReplyPlacement).
 */
import { and, eq, inArray, sql } from "drizzle-orm";

import type { DatabaseExecutor, DatabaseTransaction } from "../db/index";
import {
  externalAppInstalls,
  externalAppRegistrations,
  externalChannelBindings,
  externalInboundEvents,
  externalMessageLinks,
  feishuIngressEvents,
  feishuThreadRootWaits,
} from "../db/schema";
import { externalMessageReceiptScope } from "./externalMessageReceiptScope";
import { FEISHU_REACTION_EVENT_TYPES } from "./feishuBridgeEvents";
import { SLACK_REACTION_TARGET_WAITING } from "./slackExcludedMessageOrigin";
import {
  findFeishuAcceptedRootLink,
  findFeishuThreadRootWaiters,
  markFeishuThreadRootWaitBindingChanged,
  markFeishuThreadRootWaitDelivered,
  registerFeishuThreadRootWait,
  settleFeishuThreadRootWait,
  type FeishuThreadRootWait,
} from "./feishuBridgeThreadRootWaits";

/**
 * The Feishu decryptor's refusal when this replica's keyring lacks the key
 * the row names (Tenny #72 90634281): the event is released to be retried,
 * never ended. A row that does not open under a key the replica holds is.
 */
export class FeishuPayloadKeyUnavailable extends Error {
  constructor() {
    super("Feishu payload key is not held by this replica");
    this.name = "FeishuPayloadKeyUnavailable";
  }
}
export const FEISHU_PAYLOAD_KEY_UNAVAILABLE = "payload_key_unavailable";

/** A Feishu reply released to wait for its thread root (its shared event's outcome_reason). */
export const FEISHU_THREAD_ROOT_WAITING = "feishu_thread_root_waiting";
/** A Feishu event whose pair moved (new pair, reinstall, disconnect): ended, never committed elsewhere. */
export const FEISHU_BINDING_CHANGED = "binding_changed";
/** A Feishu reaction whose message the bridge stored and then dropped for good: it can never be shown. */
export const FEISHU_REACTION_TARGET_DROPPED = "reaction_target_dropped";

/**
 * Whether the Feishu message a waiting reaction is on was received for this pair's chat and then dropped for good:
 * its callback discarded or quarantined in the inbox, or its shared event ended without a message (dead,
 * quarantined, revoked). A message that can still commit keeps the reaction waiting (peng #18216).
 */
export async function feishuReactionTargetDropped(
  executor: DatabaseExecutor,
  event: Pick<SharedEvent, "appRegistrationId" | "providerConversationId">,
  providerMessageId: string,
): Promise<boolean> {
  const result = await executor.execute(sql`
    SELECT 1 FROM feishu_ingress_events source
    LEFT JOIN external_inbound_events shared ON shared.id = source.materialized_inbound_event_id
    WHERE source.registration_id = ${event.appRegistrationId}
      AND source.chat_id = ${event.providerConversationId}
      AND source.provider_message_id = ${providerMessageId}
      AND (source.state IN ('discarded', 'quarantined') OR shared.status IN ('dead', 'quarantined', 'revoked'))
    LIMIT 1
  `);
  return (result as unknown as { rows: unknown[] }).rows.length > 0;
}
/** A late top-level reply whose Raft channel went from private to wider while it waited: ended, not posted. */
export const FEISHU_RAFT_AUDIENCE_WIDENED = "raft_audience_widened";

type SharedEvent = typeof externalInboundEvents.$inferSelect;

/**
 * ③: why a Feishu reaction goes back to the queue and is tried again later without holding back its chat: its
 * message is not linked to Raft yet (externalReactionSyncService.ts), or it cannot be applied yet (its reactor is not
 * a listed member of the pair). Each is retried every 30 seconds until its payload expires (24 hours); a reaction has
 * its own order (Feishu's action_time per person, message and sticker), so nothing after it needs to wait.
 */
const FEISHU_REACTION_WAITING_REASONS = [SLACK_REACTION_TARGET_WAITING, "reaction_commit_blocked"] as const;

/**
 * The claim condition for the Feishu scope: no thread-root wait of this
 * event is still waiting before its deadline, and no earlier event of the
 * same chat is still to be committed, except replies that are waiting for
 * their root and reactions released to wait (FEISHU_REACTION_WAITING_REASONS). "Earlier" is F3's position in the chat's inbox (peng #72), read
 * through each event's hand-off row, never a clock: two events received in
 * the same millisecond, or on replicas whose clocks disagree, keep the order
 * Feishu's callbacks were stored in.
 */
export function feishuOrderedHead(at: Date) {
  const atText = at.toISOString();
  return sql`(NOT EXISTS (
      SELECT 1 FROM feishu_thread_root_waits own_wait
      WHERE own_wait.inbound_event_id = ${externalInboundEvents.id}
        AND own_wait.state = 'waiting' AND own_wait.deadline_at > ${atText}::timestamptz
    ) AND NOT EXISTS (
      SELECT 1 FROM feishu_ingress_events own_handoff
      JOIN feishu_ingress_events prior_handoff
        ON prior_handoff.partition_id = own_handoff.partition_id AND prior_handoff.position < own_handoff.position
      JOIN external_inbound_events prior ON prior.id = prior_handoff.materialized_inbound_event_id
      WHERE own_handoff.materialized_inbound_event_id = ${externalInboundEvents.id}
        AND prior.status IN ('queued', 'processing')
        AND NOT EXISTS (
          SELECT 1 FROM feishu_thread_root_waits prior_wait
          WHERE prior_wait.inbound_event_id = prior.id AND prior_wait.state = 'waiting'
        )
        -- Null-safe (peng #18216): a reaction not yet tried (no reason) keeps its place; only one released to wait
        -- for its target or its reactor yields it.
        AND NOT COALESCE(prior_handoff.event_type IN (${sql.join(FEISHU_REACTION_EVENT_TYPES.map((type) => sql`${type}`), sql`, `)})
          AND prior.status = 'queued'
          AND prior.outcome_reason IS NOT NULL
          AND prior.outcome_reason IN (${sql.join(FEISHU_REACTION_WAITING_REASONS.map((reason) => sql`${reason}`), sql`, `)}), false)
    ))`;
}

export type FeishuInboundPairState = "active" | "paused" | "gone";

/**
 * The event's pair now: `active` (commit), `paused` (keep waiting) or `gone`
 * (end it). With `lock`, the registration, install and binding rows are held
 * FOR SHARE in the order disconnect, unpair, pause and resume take theirs
 * (registration, install, binding), so none of them commits between this
 * check and the caller's commit.
 */
export async function feishuInboundPairState(
  executor: DatabaseExecutor,
  event: Pick<SharedEvent, "appRegistrationId" | "installId" | "bindingId" | "raftChannelId" | "providerConversationId" | "connectionEpoch" | "privacyClass">,
  options: { lock: boolean },
): Promise<FeishuInboundPairState> {
  const share = <T extends { for: (strength: "share") => unknown }>(query: T) => (options.lock ? query.for("share") : query);
  const [registration] = await (share(executor.select({ state: externalAppRegistrations.state }).from(externalAppRegistrations)
    .where(and(eq(externalAppRegistrations.id, event.appRegistrationId), eq(externalAppRegistrations.provider, "feishu")))) as Promise<{ state: string }[]>);
  if (registration?.state !== "active") return "gone";
  const [install] = await (share(executor.select({
    state: externalAppInstalls.state,
    connectionEpoch: externalAppInstalls.connectionEpoch,
  }).from(externalAppInstalls).where(and(
    eq(externalAppInstalls.id, event.installId),
    eq(externalAppInstalls.registrationId, event.appRegistrationId),
  ))) as Promise<{ state: string; connectionEpoch: number }[]>);
  // Receiving needs no token: an install whose credentials Feishu refused still receives (reauth_required).
  if (!install || install.connectionEpoch !== event.connectionEpoch || !["active", "reauth_required"].includes(install.state)) return "gone";
  const [binding] = await (share(executor.select({
    state: externalChannelBindings.state,
    channelId: externalChannelBindings.channelId,
    providerConversationId: externalChannelBindings.providerConversationId,
    connectionEpoch: externalChannelBindings.connectionEpoch,
    installId: externalChannelBindings.installId,
    registrationId: externalChannelBindings.registrationId,
    privacyClass: externalChannelBindings.privacyClass,
  }).from(externalChannelBindings).where(eq(externalChannelBindings.id, event.bindingId))) as Promise<{
    state: string; channelId: string; providerConversationId: string; connectionEpoch: number; installId: string; registrationId: string;
    privacyClass: string;
  }[]>);
  if (
    !binding
    || binding.state === "revoked"
    || binding.registrationId !== event.appRegistrationId
    || binding.installId !== event.installId
    || binding.channelId !== event.raftChannelId
    || binding.providerConversationId !== event.providerConversationId
    || binding.connectionEpoch !== event.connectionEpoch
    // The audience it was handed off for (design 4.3: rechecked before any commit, a timed-out reply's included).
    || binding.privacyClass !== event.privacyClass
  ) return "gone";
  return binding.state === "active" ? "active" : "paused";
}

/** The wait registered for this shared event, if any. */
async function waitOf(tx: DatabaseTransaction, inboundEventId: string): Promise<FeishuThreadRootWait | null> {
  const [wait] = await tx.select().from(feishuThreadRootWaits).where(eq(feishuThreadRootWaits.inboundEventId, inboundEventId)).limit(1);
  return wait ?? null;
}

/**
 * The pair moved (in the transaction holding the event's row lock): a wait
 * that still owes a reply ends `binding_changed` and ends its shared event
 * (markFeishuThreadRootWaitBindingChanged); otherwise the event itself is
 * ended here. Payload erased either way.
 */
export async function endFeishuSharedEventForPairChange(
  tx: DatabaseTransaction,
  event: SharedEvent,
  terminal: Record<string, unknown> & { outcomeReason: string },
  at: Date,
): Promise<void> {
  const wait = await waitOf(tx, event.id);
  if (wait && await markFeishuThreadRootWaitBindingChanged(tx, { waitId: wait.id, at })) {
    // The wait ended the event as `binding_changed`; the event keeps the caller's own reason.
    await tx.update(externalInboundEvents).set({ outcomeReason: terminal.outcomeReason as string })
      .where(and(eq(externalInboundEvents.id, event.id), eq(externalInboundEvents.status, "revoked")));
    return;
  }
  await tx.update(externalInboundEvents).set(terminal).where(and(
    eq(externalInboundEvents.id, event.id),
    inArray(externalInboundEvents.status, ["queued", "processing"]),
  ));
}

export type FeishuReplyPlacement =
  /** Commit into the thread of the root receipt `rootLinkId`: its accepted link in exactly this pair and generation. */
  | { kind: "thread"; waitId: string | null; rootLinkId: string }
  /** Commit top-level with the missing-root notice (the wait timed out, or no wait can be kept for this generation). */
  | { kind: "top_level"; waitId: string | null }
  /** Released to the queue to wait for the root (the caller ends its transaction). */
  | { kind: "waiting" }
  /** Ended here with its wait (the caller ends its transaction): the root receipt the wait chose is gone. */
  | { kind: "ended"; reason: string };

/** The root receipt a wait chose was deleted or left the reply's pair and scope before delivery (peng #72). */
export const FEISHU_THREAD_ROOT_LINK_GONE = "thread_root_link_gone";

/**
 * Where a Feishu reply goes (design 4.3; 0-A2), in its commit transaction,
 * which already holds the event's row lock, its pair's rows and its parent
 * channel. The root counts only through the accepted root link in exactly
 * this pair and generation (findFeishuAcceptedRootLink, the one the wait is
 * settled by, peng #72 ba5e8d73): a root from an earlier pair of the same
 * group and channel does not take the reply. Called only for a reply.
 */
export async function decideFeishuReplyPlacement(
  tx: DatabaseTransaction,
  event: SharedEvent,
  input: {
    providerRootId: string;
    /** The bound channel's canonical storage (the receipt scope a root must be in). */
    parentChannelId: string;
    at: Date;
    /** The shared event's terminal state for `reason` (the worker's own tombstone). */
    terminal(reason: string): Record<string, unknown> & { outcomeReason: string };
  },
): Promise<FeishuReplyPlacement> {
  /** The receipt `linkId`, locked, if it is still this pair and generation's accepted root in the receipt scope. */
  const usableRoot = async (linkId: string): Promise<boolean> => {
    const [link] = await tx.select({ id: externalMessageLinks.id }).from(externalMessageLinks).where(and(
      eq(externalMessageLinks.id, linkId),
      eq(externalMessageLinks.provider, "feishu"),
      eq(externalMessageLinks.installId, event.installId),
      eq(externalMessageLinks.bindingId, event.bindingId),
      eq(externalMessageLinks.bindingEpoch, event.bindingEpoch),
      eq(externalMessageLinks.connectionEpoch, event.connectionEpoch),
      eq(externalMessageLinks.providerMessageId, input.providerRootId),
      eq(externalMessageLinks.outcomeState, "accepted"),
      eq(externalMessageLinks.authorityState, "active"),
      externalMessageReceiptScope(tx, { ...event, canonicalRaftChannelId: input.parentChannelId }),
    )).for("update").limit(1);
    return Boolean(link);
  };
  const existing = await waitOf(tx, event.id);
  if (!existing) {
    const root = await findFeishuAcceptedRootLink(tx, {
      installId: event.installId,
      bindingId: event.bindingId,
      bindingEpoch: event.bindingEpoch,
      connectionEpoch: event.connectionEpoch,
      providerRootId: input.providerRootId,
    });
    if (root && await usableRoot(root.id)) return { kind: "thread", waitId: null, rootLinkId: root.id };
  }
  // The hand-off row this event was materialized from (the wait's scope comes from it).
  const [handoff] = await tx.select({ id: feishuIngressEvents.id }).from(feishuIngressEvents)
    .where(eq(feishuIngressEvents.materializedInboundEventId, event.id)).limit(1);
  const wait = existing
    ? await settleFeishuThreadRootWait(tx, { waitId: existing.id, at: input.at })
    : handoff ? await registerFeishuThreadRootWait(tx, { ingressEventId: handoff.id, at: input.at }) : null;
  if (!wait) {
    // No wait can be kept in this generation (the pair was paused and resumed since the hand-off, or the
    // hand-off row is gone), and no root of it is linked: a visible top-level result now, not a reply
    // that waits for nothing.
    return { kind: "top_level", waitId: null };
  }
  switch (wait.state) {
    case "waiting":
      await tx.update(externalInboundEvents).set({
        status: "queued",
        leaseOwner: null,
        leaseExpiresAt: null,
        outcomeReason: FEISHU_THREAD_ROOT_WAITING,
        updatedAt: input.at,
      }).where(and(eq(externalInboundEvents.id, event.id), eq(externalInboundEvents.status, "processing")));
      return { kind: "waiting" };
    case "root_linked":
      // The wait's stored choice is the receipt the reply goes under, never another one. If that receipt was
      // deleted or left the reply's pair and scope, the reply and its wait are settled, with the reason.
      if (await usableRoot(wait.rootLinkId!)) return { kind: "thread", waitId: wait.deliveredAt ? null : wait.id, rootLinkId: wait.rootLinkId! };
      await endFeishuSharedEventForPairChange(tx, event, input.terminal(FEISHU_THREAD_ROOT_LINK_GONE), input.at);
      return { kind: "ended", reason: FEISHU_THREAD_ROOT_LINK_GONE };
    case "timed_out":
      return { kind: "top_level", waitId: wait.deliveredAt ? null : wait.id };
    default:
      // binding_changed / cancelled: the caller's pair check ends the event.
      return { kind: "top_level", waitId: null };
  }
}

/** In the reply's own commit: its wait's result is delivered. */
export async function markFeishuReplyDelivered(tx: DatabaseTransaction, waitId: string | null, at: Date): Promise<void> {
  if (waitId) await markFeishuThreadRootWaitDelivered(tx, { waitId, at });
}

/**
 * In the commit that links a Feishu message: the replies waiting for it as
 * their root, in exactly this pair and generation, are settled now (each to
 * `root_linked`, as the root is accepted before their deadline). Their shared
 * events are not touched here: the claim finds them once their wait is
 * decided.
 */
export async function wakeFeishuRepliesWaitingFor(
  tx: DatabaseTransaction,
  event: SharedEvent,
  providerMessageId: string,
  at: Date,
): Promise<void> {
  const waiters = await findFeishuThreadRootWaiters(tx, {
    registrationId: event.appRegistrationId,
    installId: event.installId,
    bindingId: event.bindingId,
    bindingEpoch: event.bindingEpoch,
    connectionEpoch: event.connectionEpoch,
    providerRootId: providerMessageId,
  });
  for (const waiter of waiters) await settleFeishuThreadRootWait(tx, { waitId: waiter.id, at });
}
