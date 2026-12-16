// What the action card frame reads from `actionMetadata` alone, beside the
// spec that draws its body (ActionCardSpecCard.tsx): who may operate the card,
// the /api/actions mutations, the product-funnel events and the "Committed by"
// line (also on the view-only card with no spec, ActionCard.tsx).

import { useCallback, useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { readActionCardEndedRefusal } from "./actionCardEndedRefusal";
import {
  ACTION_CARD_TYPES_WITHOUT_AUTHORITY,
  getServerCapabilities,
  isActionCardReadOnlyInServer,
} from "@botiverse/raft-shared";
import {
  ACTION_CARD_ALREADY_EXECUTED_ERROR_CODE,
  ACTION_CARD_ALREADY_EXECUTED_STATUS,
  ACTION_CARD_FORM_INVALID_ERROR_CODE,
  ACTION_CARD_FORM_INVALID_STATUS,
} from "@botiverse/raft-shared/src/actionCardSpec";
import type {
  ActionCardAlreadyExecutedBody,
  ActionCardFormInvalidBody,
  ActionCardFormIssue,
  ActionCardFormSubmission,
  ActionCardMetadata,
  ActionCardSpecEntityRef,
  ActionCardState,
} from "@botiverse/raft-shared";
import api from "../../api/client";
import { markAgentFeedbackSent } from "../../feedback/agentFeedbackSentFlag";
import { useServerPermissions } from "../../hooks/useServerPermissions";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import { PEER_VIEW_OPERABLE_ACTION_TYPES, isOutsideActionCardCarrier, isPeerServerCarrierEligible } from "./actionCardCarrierAccess";
import { useAgentStore } from "../../store/agentStore";
import { useAuthStore } from "../../store/authStore";
import { useChannelStore } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import { applyLocalMessagePatch } from "../../store/messageUpdatedApply";
import { withSecondFactorStepUp } from "../settings/secondFactorStepUp";
import { useServerStore } from "../../store/serverStore";
import { useThreadStore } from "../../store/threadStore";
import { canViewAgentPrivateSurfaces } from "../../utils/agentVisibility";
import { questionAddresseeId, questionAddresseeUserId, useQuestionAddresseeName } from "./questionCardAddressee";
import { channelDisplayName } from "../agent/channelDisplayName";

/**
 * The states this build draws. States are additive: a card in one it doesn't
 * know (the server added it later) has ended as far as this build can tell,
 * so the spec card shows it view-only and folded, with nothing to press (as
 * the view-only card with no spec shows any card).
 */
const KNOWN_CARD_STATES: readonly ActionCardState[] = ["prepared", "executed", "frozen", "reconfirm_required", "expired"];

/** Whether a card is in a state this build doesn't know (a card stored without one is prepared, as the server reads it). */
export function isUnknownActionCardState(state: ActionCardState | undefined): boolean {
  return Boolean(state) && !KNOWN_CARD_STATES.includes(state!);
}

export interface ActionCardMutationResponse {
  messageId: string;
  metadata: ActionCardMetadata;
}

// Product-funnel event types a card is allowed to emit. Mirrors the
// server-side `CLIENT_EVENT_TYPES` whitelist in routes/actions.ts. Server
// rejects anything else; DB check constraint is the second line of defense.
//
// Note: `action_card.execute_success` is intentionally NOT here — server-
// only per Dozy guardrail (#proj-permission:13b42cc0 msg=a1dbc464). Funnel
// "successes" must come from the server-authoritative path (executeActionCard
// or markActionCardExecuted) so a client can't manufacture them.
export type ActionCardClientEventType =
  | "action_card.open"
  | "action_card.dismiss"
  | "action_card.execute_attempt"
  | "action_card.execute_fail";

export type ActionCardErrorClass =
  | "validation"
  | "permission"
  | "not_found"
  | "conflict"
  | "network"
  | "unknown";

export interface ActionCardDismissMetadata {
  dismiss_reason?: "close_button" | "esc" | "backdrop" | "route_change";
}

// `OpenMetadata` and `AttemptMetadata` are intentionally empty: server
// derives `action_type` from the validated card row, so client-side
// hints would be ignored anyway.
export type ActionCardEventMetadata =
  | Record<string, never>
  | ActionCardDismissMetadata
  | ActionCardFailMetadata;

export interface ActionCardFailMetadata {
  error_class?: ActionCardErrorClass;
  error_code?: string;
  http_status?: number;
}

/**
 * Coarse client-side classifier mirroring server `classifyExecuteError`.
 * Used for `execute_fail` events emitted by the dialog-driven path. Only
 * returns categorical buckets — never raw caught text. Matches the
 * server's enum so SQL groups consistently across both emit paths.
 */
export function classifyClientError(err: unknown): ActionCardFailMetadata {
  const e = err as
    | { response?: { status?: number; data?: { error?: string; code?: string } }; code?: string; message?: string }
    | null;
  if (!e || typeof e !== "object") return { error_class: "unknown" };

  const status = e.response?.status;
  const code = e.response?.data?.code ?? (typeof e.code === "string" ? e.code : undefined);
  const out: ActionCardFailMetadata = { error_class: "unknown" };
  if (typeof status === "number") out.http_status = status;
  if (typeof code === "string" && code.length > 0 && code.length <= 64) out.error_code = code;

  if (status === 400) out.error_class = "validation";
  else if (status === 401 || status === 403) out.error_class = "permission";
  else if (status === 404) out.error_class = "not_found";
  else if (status === 409) out.error_class = "conflict";
  else if (status === undefined && (e.code === "ERR_NETWORK" || /network/i.test(String(e.message ?? "")))) {
    out.error_class = "network";
  }
  return out;
}

/**
 * Best-effort: emit a product-funnel event for a card (by its message).
 * Failures are swallowed here just like on the server side — a wobbly funnel
 * must never block the underlying user action. The server validates the card
 * + access and re-derives `action_type` from the canonical card row, so the
 * metadata passed here is intentionally minimal.
 */
export function emitActionCardEvent(messageId: string, eventType: ActionCardClientEventType, payload?: ActionCardEventMetadata): void {
  api
    .post(`/actions/${messageId}/event`, { eventType, metadata: payload ?? {} })
    .catch((err) => {
      // Silent: the funnel is best-effort.
      console.debug("[actionCard] event emit failed:", eventType, err);
    });
}

/**
 * `emitActionCardEvent` bound to one card. The funnel is the cards agents
 * prepare: a person's card (`requesterUserId`) sends nothing (the server
 * records nothing for one either).
 */
export function useActionCardEvents(messageId: string, metadata: Pick<ActionCardMetadata, "requesterUserId">) {
  const personCard = Boolean(metadata.requesterUserId);
  return useCallback(
    (eventType: ActionCardClientEventType, payload?: ActionCardEventMetadata): void => {
      if (!personCard) emitActionCardEvent(messageId, eventType, payload);
    },
    [messageId, personCard],
  );
}

/**
 * Applies a mutation response to the message store. The server also emits
 * `message:updated`, but applying the response keeps the clicked card in sync
 * even if realtime delivery lags or is missed.
 */
export function useApplyActionCardMutation(channelId: string) {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return useCallback(
    (out: ActionCardMutationResponse): void => {
      applyLocalMessagePatch(
        { id: out.messageId, channelId, actionMetadata: out.metadata },
        { source: "action_card", expectHit: mountedRef.current },
      );
    },
    [channelId],
  );
}

/**
 * Executes the prepared action, under the card's optimistic version; a form
 * card sends its form's values with it (form.v1). A card whose kind needs a
 * second factor (approver or step_up) is refused with 403
 * `second_factor_step_up_required` before anything happens: "Verify it's you"
 * opens and the execute goes once more. Closing it rejects with
 * SecondFactorStepUpCancelled, which callers treat as nothing happened.
 */
export async function executeActionCard(
  messageId: string,
  confirmationVersion: number | undefined,
  form?: ActionCardFormSubmission,
): Promise<ActionCardMutationResponse> {
  const { data } = await withSecondFactorStepUp(
    () => api.post<ActionCardMutationResponse>(
      `/actions/${messageId}/execute`,
      { expectedState: "prepared", expectedConfirmationVersion: confirmationVersion, ...(form ? { form } : {}) },
    ),
    "actionCard",
  );
  // A feedback card sent through its form sheet: the inbox stops suggesting
  // an agent's draft (FeedbackAgentHint). Its native dialog marks it too.
  if (data.metadata?.state === "executed" && data.metadata.action?.type === "feedback:submit") {
    markAgentFeedbackSent(useAuthStore.getState().user?.id);
  }
  return data;
}

/**
 * Why a form submission failed, from execute's error body (form.v1): 422
 * FORM_INVALID with its issues, 409 ALREADY_EXECUTED with the card as it is
 * now, or anything else (a refusal, the network) as a sentence.
 */
export type ActionCardFormSubmitFailure =
  | { kind: "invalid"; issues: ActionCardFormIssue[] }
  // "Verify it's you" closed: nothing was sent through, the sheet stays as it was.
  | { kind: "cancelled" }
  // A question card's answer that waited for an Undo while the card changed (ended, froze): not sent.
  | { kind: "card_changed" }
  | { kind: "already_executed"; metadata: ActionCardMetadata }
  // 409 CARD_WITHDRAWN / CARD_CLOSED: its agent withdrew it or a person closed it; nothing ran. Redrawn from `metadata`.
  | { kind: "ended"; metadata: ActionCardMetadata; message: string }
  | { kind: "failed"; message: string };


export function readActionCardFormSubmitFailure(err: unknown, fallback: string): ActionCardFormSubmitFailure {
  const response = (err as { response?: { status?: number; data?: unknown } } | null)?.response;
  // The error body, untrusted: each branch checks the fields it reads.
  const data = response?.data as Partial<Omit<ActionCardFormInvalidBody, "code" | "errorCode"> & Omit<ActionCardAlreadyExecutedBody, "code" | "errorCode"> & { errorCode: string }> | undefined;
  if (response?.status === ACTION_CARD_FORM_INVALID_STATUS && data?.errorCode === ACTION_CARD_FORM_INVALID_ERROR_CODE && Array.isArray(data.issues)) {
    return { kind: "invalid", issues: data.issues };
  }
  if (response?.status === ACTION_CARD_ALREADY_EXECUTED_STATUS && data?.errorCode === ACTION_CARD_ALREADY_EXECUTED_ERROR_CODE && data.metadata) {
    return { kind: "already_executed", metadata: data.metadata };
  }
  const ended = readActionCardEndedRefusal(err);
  if (ended) return { kind: "ended", metadata: ended, message: actionCardErrorText(err, fallback) };
  return { kind: "failed", message: actionCardErrorText(err, fallback) };
}

/** Confirms a `reconfirm_required` card again. */
export async function reconfirmActionCard(messageId: string): Promise<ActionCardMutationResponse> {
  const { data } = await api.post<ActionCardMutationResponse>(`/actions/${messageId}/reconfirm`);
  return data;
}

/** The server's error sentence for a failed mutation, else `fallback`. */
export function actionCardErrorText(err: unknown, fallback: string): string {
  const e = err as { response?: { data?: { error?: string } }; message?: string } | null;
  return e?.response?.data?.error ?? e?.message ?? fallback;
}

/**
 * Whether this viewer may operate the card, and why not. Read-only when the
 * card belongs to another server (a joint projection), unless the viewer is
 * also a member there and the card is one that may be run from a peer's view
 * (isActionCardOperableFromPeerServer), when every check below is judged by
 * their role on the card's target server, as the server judges it; else blocked in an
 * archived channel, for a guest outside its own channel, outside the channel, or without the
 * capability the action's type needs, whoever asked for it (an agent or a
 * person): agent:create takes Create Agents, agent:migrate its Agent's
 * creator or Migrate Agents (a personal assistant: its owner), as the
 * migration route does, a seat request (seats:add) an owner who manages billing; a question card asked of one person
 * (`question:ask`, addressee `user`) is theirs alone to answer, everyone else
 * waits for them (question-card spec §3.1; the server answers anyone else 403
 * NOT_ADDRESSEE), and a request card (`request:prepare`) is decided only by
 * the person it is for (RFC 085 §4.2); and whoever sent the card doesn't answer it. Display only:
 * the server checks again on every mutation, visibility first.
 */
export function useActionCardAccess({ messageId, metadata, channelId, parentChannelId }: {
  messageId: string;
  metadata: ActionCardMetadata;
  channelId: string;
  /** The channel the carrier conversation hangs off, as the surface drawing it knows it (a thread's or a task
   *  conversation's parent channel; a channel's own id). */
  parentChannelId?: string;
}) {
  const { formatMessage } = useIntl();
  // Whose membership decides, as the server's channelService.getChannelMembershipAuthorityChannelId: a thread's or a
  // task conversation's parent channel (a task conversation is its own channel, never in the store), else the
  // carrier's own channel. Unknown to the store: blocked, below.
  const authorityChannelId = useThreadStore((state) =>
    parentChannelId && parentChannelId !== channelId
      ? parentChannelId
      : state.openThreadChannelId === channelId ? state.openParentChannelId : channelId
  );
  const carrierChannel = useChannelStore((state) =>
    findStoredChannel(state, authorityChannelId)
  );
  const currentServerId = useServerStore((state) => state.current?.id);
  const currentServerName = useServerStore((state) => state.current?.name);
  const currentServerRole = useServerStore((state) => state.current?.role);
  const { capabilities, role } = useServerPermissions();
  const viewerId = useAuthStore((state) => state.user?.id);
  const addresseeId = questionAddresseeId(metadata);
  const addresseeName = useQuestionAddresseeName(metadata);
  const sourceReadOnly = isActionCardReadOnlyInServer(metadata.sourceServerId, currentServerId);
  // The viewer's role on the card's target server when it is another server's card: from their own server list
  // (null: not a member there).
  const targetServerRole = useServerStore((state) => (sourceReadOnly && metadata.sourceServerId
    ? state.servers.find((server) => server.id === metadata.sourceServerId)?.role ?? null
    : null));
  // A member of the target server (not a Guest there) on a joint carrier the target is an active side of: the
  // server would let them operate the card from this view. Operable here only for the types this client sends
  // through the card's own routes (isActionCardOperableFromPeerServer); the server runs it on the target server.
  const peerCarrierEligible = sourceReadOnly && isPeerServerCarrierEligible({
    targetServerId: metadata.sourceServerId,
    targetServerRole,
    carrierChannel,
  });
  const peerViewOperable = peerCarrierEligible && PEER_VIEW_OPERABLE_ACTION_TYPES.has(metadata.action.type);
  // Whose role and capabilities decide: the target server's on a card run from a peer view, else this server's.
  const operatingRole = peerViewOperable ? targetServerRole ?? undefined : currentServerRole;
  const operatingServerRole = peerViewOperable ? targetServerRole : role;
  const operatingCapabilities = peerViewOperable ? getServerCapabilities(targetServerRole) : capabilities;
  // A migrate card's Agent, as this viewer's store has it (the migration route's rule: actionCardAuthority's `agent`).
  const migrateAgentId = metadata.action.type === "agent:migrate" ? metadata.action.agentId ?? null : null;
  const migrateAgent = useAgentStore((state) => (migrateAgentId
    ? state.agents.find((agent) => agent.id.toLowerCase() === migrateAgentId.toLowerCase() && !agent.deletedAt) ?? null
    : null));
  // This store holds the viewed server's Agents only: never judged for another server's card.
  const canMigrateAgent = !sourceReadOnly && migrateAgent !== null && (migrateAgent.assistantOwnerUserId
    ? migrateAgent.assistantOwnerUserId === viewerId
    : canViewAgentPrivateSurfaces(migrateAgent, viewerId, capabilities.migrateAgents));
  // Joint carriers are shared with peer servers; the action always runs on
  // the card's target server (fixed at prepare time), never the viewer's.
  const targetServerName = metadata.targetServerName ?? null;
  const blockedReason = sourceReadOnly && !peerViewOperable
    // Eligible there, on a card that runs only from the target server's own view: go there.
    ? targetServerName && peerCarrierEligible
      ? { id: "actionCard.blocked.switchToTargetServer" as const }
      : targetServerName
      ? { id: "actionCard.blocked.targetServer" as const }
      : { id: "actionCard.blocked.sourceWorkspace" as const }
    : carrierChannel?.archivedAt
    ? { id: "actionCard.blocked.archived" as const }
    // A Guest runs cards in its own channel by its own permissions (matrix
    // §1): only the types the shared authority table marks `none`, as a Guest
    // holds no server capability; it never joins another channel.
    : operatingRole === "guest"
        && (carrierChannel?.joined !== true || !ACTION_CARD_TYPES_WITHOUT_AUTHORITY.has(metadata.action.type))
      ? { id: "actionCard.blocked.guest" as const }
      : isOutsideActionCardCarrier(carrierChannel, operatingRole)
        ? { id: "actionCard.blocked.notMember" as const }
        // Both make an Agent (actionCardAuthority: createAgents), as the Create Agent and Connect external agent dialogs.
        : (metadata.action.type === "agent:create" || metadata.action.type === "agent:create_external") && !operatingCapabilities.createAgents
          ? { id: "actionCard.blocked.needCreateAgents" as const }
          : metadata.action.type === "agent:migrate" && !canMigrateAgent
            ? { id: "actionCard.blocked.needMigrateAgents" as const }
          // Invites outside the server go from its owners and admins (actionCardAuthority: federateChannels).
          : metadata.action.type === "channel:invite_external" && !operatingCapabilities.federateChannels
            ? { id: "actionCard.blocked.needFederateChannels" as const }
          : metadata.action.type === "seats:add" && !(operatingServerRole === "owner" && operatingCapabilities.manageBilling)
            ? { id: "actionCard.blocked.ownerOnly" as const }
            // Asked of someone else: the person asked answers, by their id (never the handle the agent wrote).
            // A request card for someone else: they decide. Every such card says it alike (ActionCardWaitingOnRow).
            : addresseeId && addresseeId !== viewerId?.toLowerCase()
              ? { id: "actionCard.question.waiting" as const, waitsOnAddressee: true as const }
            // Whoever sent a card doesn't answer it (an agent never runs its own).
            : metadata.requesterUserId && metadata.requesterUserId === viewerId
              ? { id: "actionCard.blocked.ownRequest" as const }
              : null;
  const blockedReasonText = blockedReason?.id === "actionCard.blocked.targetServer" || blockedReason?.id === "actionCard.blocked.switchToTargetServer"
    ? formatMessage({ id: blockedReason.id }, { server: targetServerName ?? "" })
    : blockedReason?.id === "actionCard.blocked.notMember"
    ? formatMessage(
        { id: blockedReason.id },
        { channel: carrierChannel ? channelDisplayName(carrierChannel, { formatMessage }).label : formatMessage({ id: "actionCard.title.channelFallback" }) },
      )
    : blockedReason?.id === "actionCard.question.waiting"
    ? formatMessage({ id: blockedReason.id }, { person: addresseeName ?? "" })
    : blockedReason?.id === "actionCard.blocked.needMigrateAgents"
    ? formatMessage(
        { id: blockedReason.id },
        { agent: migrateAgent ? migrateAgent.displayName || migrateAgent.name : formatMessage({ id: "message.author.agentFallback" }) },
      )
    : blockedReason
      ? formatMessage({ id: blockedReason.id })
      : null;
  // Asked of, or a request for, someone else: the card waits on them (cards-in-messages.md, Phases:
  // Waiting, open, no buttons; the action row says whom): a reference to them by their id as stored,
  // its fallback the addressee's display name, or "Someone" when this viewer's store doesn't have
  // them. Every other reason reads View only.
  const addresseeUserId = questionAddresseeUserId(metadata);
  const waitingOn: (ActionCardSpecEntityRef & { kind: "user" }) | null = blockedReason !== null && "waitsOnAddressee" in blockedReason && addresseeUserId && addresseeName
    ? { kind: "user", id: addresseeUserId, fallback: addresseeName }
    : null;
  return {
    carrierChannel,
    currentServerId,
    currentServerName,
    sourceReadOnly,
    targetServerName,
    canOperateCard: blockedReason === null,
    blockedReasonText,
    waitingOn,
    blockedReasonId: `action-card-blocked-${messageId}`,
  };
}

/**
 * "Handled by <user> · <time>" on a done card, with a spec or not (DS
 * `.rf-action__done`): the name in ink, the time in Space Mono. A question
 * card says "Answered by <user>" (question-card spec §8), an invite card
 * "Handled by <user>", whatever was sent or connected (#wg-rbac:#123).
 */
export function CommittedByLine({ metadata }: { metadata: ActionCardMetadata }) {
  const { formatMessage } = useIntl();
  const { formatMessageTime } = useTimeFormatter();
  if (!metadata.executedByUserName) return null;
  const executedTime = metadata.executedAt ? formatMessageTime(metadata.executedAt) : "";
  return (
    <>
      {formatMessage(
        // An account-request connect card reads "Answered by" whatever the answer (mcpAccountRequestCard.tsx).
        { id: metadata.action.type === "question:ask" || (metadata.action.type === "integration:connect_mcp" && metadata.action.addressee)
          ? "actionCard.question.answeredBy"
          : metadata.action.type === "channel:invite_external" ? "actionCard.inviteExternal.handledBy" : "actionCard.committedBy" },
        {
          user: metadata.executedByUserName,
          n: (c: ReactNode) => <span key="n" className="font-semibold text-foreground">{c}</span>,
        },
      )}
      {/* A narrow window wraps before the name, "<user> · <time>" kept together (a word joiner, the time unbroken). */}
      {executedTime ? (
        <>
          {"\u2060"}
          <time
            dateTime={metadata.executedAt ?? undefined}
            className="whitespace-nowrap font-mono text-mono-meta before:mx-1 before:content-['·']"
          >
            {executedTime}
          </time>
        </>
      ) : null}
    </>
  );
}
