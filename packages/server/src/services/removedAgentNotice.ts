/**
 * A removed agent's own removal notice, kept for its next start when it isn't
 * running.
 *
 * With system_messages_history_only on, the removal notice is history only, so
 * the removed agent (no longer a member: no channel delivery, and off a public
 * channel its inbox for the channel tree is purged) gets it only as an
 * intrinsic transient notice (messageService.deliverRemovedAgentHistoryOnlyNotice;
 * a joint departure: jointMembershipDepartureEffects). A transient notice has
 * no inbox row, so `deliverMessage` drops it when the agent isn't running (a
 * stopped agent, one in error, a Computer offline): the agent woke up later
 * still thinking it was in the channel (#proj-notification:#3, notice d4ffd32f).
 *
 * The live notice ends with a don't-rejoin line for the removed agent (Sage,
 * #proj-notification:#3); the channel's own row is unchanged. When that live
 * delivery is dropped, the removal is kept as a personal item (in the second
 * person, with the same line): an app event of the core system app `system.membership`
 * (`third_party_agent_events`), queued. The next-start pass
 * (thirdPartyAgentEventRedelivery.ts, `runtime_ready`) sends it once the agent's
 * next runtime runs; the hold-released pass if its Computer held it. It is not
 * a channel delivery: its target is the agent's own `agent-event:<id>`, so the
 * channel's inbox purge never touches it, and it carries no channel content
 * beyond the removal and the channel name the live notice had. A running
 * agent gets the live notice only (delivered once, as before).
 *
 * Limits (accepted): the next-start pass sends rows up to 24 h old
 * (THIRD_PARTY_EVENT_REDELIVERY_MAX_AGE_MS); an agent stopped longer finds the
 * item in `raft inbox` only (where inbox items are on). A Computer too old
 * for inbox items (the onboarding gate: 1.0.68, a per-turn runtime 1.25.3), or
 * an agent with no reported Computer version, keeps today's transient notice
 * only.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { currentDate, isExternalAgentRuntime } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { MEMBERSHIP_SYSTEM_APP, agents, thirdPartyAgentEvents, type channels } from "../db/schema";
import type { AgentMessageDeliveryResult, AgentOrchestrator } from "./agentOrchestrator";
import { deliverRemovedAgentHistoryOnlyNotice, deliverSystemNoticeToAgent } from "./messageService";
import { onboardingInstructionsAsInboxItems } from "./onboardingInboxItems";
import { releaseThirdPartyAgentEventDeliveryClaim } from "./oauthService";
import { createSystemAppAgentEvent, deliverSystemAppAgentEvent } from "./systemAppAgentEvents";
import { addTraceEvent } from "../tracing/semanticTrace";

export { MEMBERSHIP_SYSTEM_APP };

/** Kept a week: longer than the next-start pass looks back, for `raft inbox`. */
export const REMOVAL_NOTICE_TTL_MS = 7 * 24 * 60 * 60_000;

/**
 * Drops that mean the agent didn't get the live notice but can later: it
 * isn't running, is being reset, or its start failed. Not a deleted agent
 * (`agent_unavailable`) or a RaftBench service agent.
 */
const KEEP_ON_DROP: ReadonlySet<string> = new Set<Extract<AgentMessageDeliveryResult, { status: "dropped" }>["reason"]>([
  "transient_delivery_unsupported",
  "reset_in_progress",
  "wake_failed",
  "wake_suppressed",
  "cross_replica_receipt_unavailable",
  "agent_state_changed",
  "delivery_held",
]);

type DeliveryOrchestrator = Pick<AgentOrchestrator, "deliverMessage" | "onboardingWakeRoute">;

export type RemovalNoticeOutcome = "not_sent" | "delivered" | "kept" | "not_kept";

/**
 * The removal routes' call (after the removal and the purge): the live
 * history-only notice, kept for the next start when it is dropped. Flag off:
 * nothing (`not_sent`), as before.
 */
export async function deliverRemovedAgentNotice(
  agentOrchestrator: AgentOrchestrator,
  input: Parameters<typeof deliverRemovedAgentHistoryOnlyNotice>[1] & { notice: { id: string } },
): Promise<RemovalNoticeOutcome> {
  const result = await deliverRemovedAgentHistoryOnlyNotice(agentOrchestrator, {
    ...input,
    notice: { ...input.notice, content: liveRemovalNoticeContent(input.notice.content) },
  });
  if (!result) return "not_sent";
  return keepRemovalNoticeIfDropped(agentOrchestrator, result, {
    serverId: input.channel.serverId,
    agentId: input.agentId,
    objectRef: `removed:${input.notice.id}`,
    summary: removalNoticeSummary(input.channel.name),
    path: "channel_removal",
  });
}

/** A joint departure's removed agent: its own-side explanation, sent live and kept the same way. */
export async function deliverJointDepartureNotice(
  agentOrchestrator: AgentOrchestrator,
  input: {
    serverId: string;
    agentId: string;
    departureId: string;
    channel: Pick<typeof channels.$inferSelect, "id" | "name" | "type">;
    content: string;
  },
): Promise<RemovalNoticeOutcome> {
  const result = await deliverSystemNoticeToAgent(agentOrchestrator, input.agentId, {
    serverId: input.serverId,
    channel_id: input.channel.id,
    channel_name: input.channel.name,
    channel_type: input.channel.type === "private" ? "private" : "channel",
    content: input.content,
  });
  return keepRemovalNoticeIfDropped(agentOrchestrator, result, {
    serverId: input.serverId,
    agentId: input.agentId,
    objectRef: `joint-departure:${input.departureId}`,
    // The departure's own explanation says what happened and what is left; no rejoin to warn of.
    summary: `#${input.channel.name}: ${input.content}`,
    path: "joint_departure",
  });
}

/**
 * The line Sage asked every kept removal to end with (#proj-notification:#3):
 * the removal is someone's decision, so the agent asks before rejoining.
 */
export const REMOVAL_NOTICE_DONT_REJOIN = "Don't rejoin on your own: if you still need to post there, ask whoever gave you this work whether you should be added back.";

/**
 * A kept channel removal's one line (what `raft inbox read` shows), in the
 * second person: its reader is the agent that was removed (Sage).
 */
export function removalNoticeSummary(channelName: string): string {
  return `#${channelName}: you were removed from this channel. ${REMOVAL_NOTICE_DONT_REJOIN}`;
}

/** The live notice's text for the removed agent: the channel's notice, then the same don't-rejoin line. */
export function liveRemovalNoticeContent(noticeContent: string): string {
  return `${noticeContent} ${REMOVAL_NOTICE_DONT_REJOIN}`;
}

type KeptNoticeInput = {
  serverId: string;
  agentId: string;
  objectRef: string;
  summary: string;
  path: "channel_removal" | "joint_departure";
};

async function keepRemovalNoticeIfDropped(
  agentOrchestrator: DeliveryOrchestrator,
  result: AgentMessageDeliveryResult | undefined,
  input: KeptNoticeInput,
): Promise<RemovalNoticeOutcome> {
  const outcome = await decideKeep(agentOrchestrator, result, input);
  // On the removal's own span (the HTTP request; the joint departure's work):
  // which agent was removed and whether it was told, kept or neither.
  addTraceEvent("membership.removed_notice", {
    outcome: outcome.outcome,
    reason: outcome.reason,
    path: input.path,
    agent_id: input.agentId,
  });
  return outcome.outcome;
}

async function decideKeep(
  agentOrchestrator: DeliveryOrchestrator,
  result: AgentMessageDeliveryResult | undefined,
  input: KeptNoticeInput,
): Promise<{ outcome: RemovalNoticeOutcome; reason: string }> {
  if (result?.status !== "dropped") return { outcome: "delivered", reason: result?.reason ?? "no_result" };
  try {
    if (!KEEP_ON_DROP.has(result.reason)) return { outcome: "not_kept", reason: result.reason };
    if (!await removalNoticeCanBeKept(agentOrchestrator, input.agentId)) return { outcome: "not_kept", reason: "computer_too_old" };
    await keepRemovalNotice(agentOrchestrator, input);
    return { outcome: "kept", reason: result.reason };
  } catch (err) {
    // The removal itself is committed; a notice that can't be kept is logged, not a failed removal.
    console.warn(`[Membership] removal notice for agent ${input.agentId} not kept: ${err instanceof Error ? err.message : String(err)}`);
    return { outcome: "not_kept", reason: "write_failed" };
  }
}

/** An external agent reads app events from its durable inbox; a managed one needs a Computer that lists items. */
async function removalNoticeCanBeKept(agentOrchestrator: DeliveryOrchestrator, agentId: string): Promise<boolean> {
  const [agent] = await getDb().select({ runtime: agents.runtime }).from(agents).where(eq(agents.id, agentId)).limit(1);
  if (!agent) return false;
  if (isExternalAgentRuntime(agent.runtime)) return true;
  const perTurnRuntime = (await agentOrchestrator.onboardingWakeRoute(agentId)) !== "unchanged";
  return onboardingInstructionsAsInboxItems(agentId, { perTurnRuntime });
}

/**
 * Writes the item once per notice (`object_ref`), then pushes it: the agent
 * may have come up meanwhile (then it is delivered now, once: the live notice
 * was dropped). A push that is dropped again releases its claim, so the row is
 * `queued` and was claimed once, which is what the next-start pass sends.
 */
async function keepRemovalNotice(agentOrchestrator: DeliveryOrchestrator, input: KeptNoticeInput): Promise<void> {
  const event = await getDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${MEMBERSHIP_SYSTEM_APP}:${input.agentId}:${input.objectRef}`}, 0))`);
    const [earlier] = await tx.select({ id: thirdPartyAgentEvents.id }).from(thirdPartyAgentEvents).where(and(
      eq(thirdPartyAgentEvents.agentId, input.agentId),
      isNull(thirdPartyAgentEvents.clientId),
      eq(thirdPartyAgentEvents.systemApp, MEMBERSHIP_SYSTEM_APP),
      eq(thirdPartyAgentEvents.objectRef, input.objectRef),
    )).limit(1);
    if (earlier) return null;
    return createSystemAppAgentEvent({
      executor: tx,
      serverId: input.serverId,
      agentId: input.agentId,
      systemApp: MEMBERSHIP_SYSTEM_APP,
      kind: "notification",
      summary: input.summary,
      payload: {},
      ttlMs: REMOVAL_NOTICE_TTL_MS,
      now: currentDate(),
      objectRef: input.objectRef,
      // No related conversation: the agent can no longer read the channel.
      relatedChannelId: null,
    });
  });
  if (!event) return;
  let pushed: AgentMessageDeliveryResult | undefined;
  await deliverSystemAppAgentEvent({
    event,
    deliverer: agentOrchestrator,
    onDeliveryResult: (result) => { pushed = result; },
    onDeliveryError: (err) => {
      console.warn(`[Membership] push of kept removal notice to agent ${input.agentId} failed; it stays queued: ${err instanceof Error ? err.message : String(err)}`);
    },
  });
  if (pushed?.status === "dropped") await releaseThirdPartyAgentEventDeliveryClaim(event.id);
}
