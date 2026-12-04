// The lines a question card's frame writes under its title once it ended
// without an answer (question-card spec §4.4, §8): expired ("Mei didn't
// answer within 3 days. Scout was told."), handled by a person's message ("Handled via
// Mei's message", linked; #triage:#672), withdrawn ("Scout withdrew
// these questions.") and closed by a person who could answer it ("Mei closed
// this"; served `expired` with who closed it, isClosedActionCard). The server never rebuilds an expired, withdrawn or closed card
// (it changes only the state), so the frame says it: the person asked, or the one who closed it, by
// their id, as this viewer knows them (never the handle the agent wrote), the
// agent that asked by the card's `requesterAgentId`, as this viewer's agents
// list names it (a card prepared before the id was written: the agent its
// form's description names, legacyAskingAgentRef; else "Someone").

import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { TextLink } from "@botiverse/raft-ui";
import { isClosedActionCard, QUESTION_ASK_FORM_ID, QUESTION_ASK_LIMITS } from "@botiverse/raft-shared";
import type { ActionCardMetadata, ActionCardRenderedCard, ActionCardSpecEntityRef } from "@botiverse/raft-shared";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useAgentStore } from "../../store/agentStore";
import { useChannelStore } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import { useServerStore } from "../../store/serverStore";
import { isActionCardShownExpired } from "./actionCardExpired";
import { useQuestionAddresseeName } from "./questionCardAddressee";

/**
 * LEGACY, remove after 2026-12-04 (cards expire within 30 days): a card
 * prepared before #12897 has no requesterAgentId; the agent param of its
 * form's description (buildQuestionAskForms' "who sees the answers") names
 * the agent that asked.
 */
function legacyAskingAgentRef(card: ActionCardRenderedCard): ActionCardSpecEntityRef | null {
  const description = card.forms && Object.hasOwn(card.forms, QUESTION_ASK_FORM_ID) ? card.forms[QUESTION_ASK_FORM_ID]?.description : undefined;
  if (!description || typeof description === "string") return null;
  const agent = description.params?.agent;
  return typeof agent === "object" && agent !== null && agent.kind === "agent" ? agent : null;
}

/** How long the card waited, in the largest whole unit (3 days, 12 hours, 90 minutes), as the locale writes it. */
function formatQuestionWait(minutes: number, locale: string): string {
  const [unit, count] = minutes % 1440 === 0 ? ["day", minutes / 1440] as const
    : minutes % 60 === 0 ? ["hour", minutes / 60] as const
      : ["minute", minutes] as const;
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(count);
}

/**
 * Where the card was posted, for the link to the message that handled it: the card's message and conversation, and
 * the parent channel when the surface drawing it is a thread or task conversation.
 */
export interface QuestionCardPlace {
  messageId: string;
  channelId: string;
  parentChannelId?: string;
}

/**
 * The link to the person's message a withdrawn card was handled by (#triage:#672): in the card's thread, or beside
 * the card in a channel or DM. A card drawn inside a thread or task conversation gets no link (its own parent message
 * isn't known here); the line still names whose message it was.
 */
function useHandledByOpen(metadata: ActionCardMetadata, place: QuestionCardPlace | undefined): (() => void) | null {
  const nav = useAppNavigate();
  const isDm = useChannelStore((state) => (place ? findStoredChannel(state, place.channelId)?.type === "dm" : false));
  const handled = metadata.state === "withdrawn" ? metadata.handledBy : null;
  if (!handled || !place) return null;
  if (handled.inCardThread) return () => nav.toThreadMessage(place.channelId, place.messageId, handled.messageId, isDm ? "dm" : "channel");
  if (place.parentChannelId && place.parentChannelId !== place.channelId) return null;
  return () => (isDm ? nav.toDmMessage(place.channelId, handled.messageId) : nav.toMessage(place.channelId, handled.messageId));
}

/** The ended question card's line: why it ended and who was told; null for any other card or state. */
export function QuestionCardEndedLine({ metadata, card, ...place }: { metadata: ActionCardMetadata; card: ActionCardRenderedCard } & Partial<QuestionCardPlace>) {
  const { formatMessage, locale } = useIntl();
  const action = metadata.action;
  // Not the For row's fallback: the server fills it from the handle the agent wrote.
  const person = useQuestionAddresseeName(metadata);
  const legacyRef = metadata.requesterAgentId ? null : legacyAskingAgentRef(card);
  const agentId = metadata.requesterAgentId ?? legacyRef?.id ?? null;
  const agent = useAgentStore((state) => (agentId ? state.agents.find((candidate) => candidate.id === agentId) : undefined));
  // Who closed it, as this viewer knows them; someone no longer a member here by the handle the server stored.
  const closedById = metadata.closedBy?.userId.toLowerCase() ?? null;
  const closer = useServerStore((state) => (closedById ? state.members.find((candidate) => candidate.userId.toLowerCase() === closedById) : undefined));
  // Whose message handled it, as this viewer knows them; else by the handle the server stored.
  const handlerId = metadata.state === "withdrawn" ? metadata.handledBy?.userId.toLowerCase() ?? null : null;
  const handler = useServerStore((state) => (handlerId ? state.members.find((candidate) => candidate.userId.toLowerCase() === handlerId) : undefined));
  const openHandledBy = useHandledByOpen(metadata, place.messageId && place.channelId ? { messageId: place.messageId, channelId: place.channelId, parentChannelId: place.parentChannelId } : undefined);
  if (action.type !== "question:ask") return null;
  const agentName = agent?.displayName || agent?.name || legacyRef?.fallback || formatMessage({ id: "actionCard.person.someone" });
  // A closed card is served `expired` with who closed it: told from an expiry before the expired line below.
  if (isClosedActionCard(metadata)) {
    const closedBy = closer?.displayName || closer?.name || metadata.closedBy?.handle || formatMessage({ id: "actionCard.person.someone" });
    return <>{formatMessage({ id: "actionCard.question.closedLine" }, { person: closedBy })}</>;
  }
  if (metadata.state === "withdrawn" && metadata.handledBy) {
    const person = handler?.displayName || handler?.name || metadata.handledBy.handle;
    return (
      <>
        {formatMessage({ id: "actionCard.question.handledLine" }, {
          person,
          link: (chunks: ReactNode) => (openHandledBy
            ? <TextLink key="link" onClick={openHandledBy} data-testid="question-card-handled-by">{chunks}</TextLink>
            : <span key="link">{chunks}</span>),
        })}
      </>
    );
  }
  if (metadata.state === "withdrawn") {
    return <>{formatMessage({ id: "actionCard.question.withdrawnLine" }, { agent: agentName, count: action.questions.length })}</>;
  }
  if (!isActionCardShownExpired(metadata)) return null;
  // An older stored card without it waited the default (QUESTION_ASK_LIMITS).
  const minutes = Number.isFinite(action.expiresInMinutes) && action.expiresInMinutes > 0 ? action.expiresInMinutes : QUESTION_ASK_LIMITS.expiresInMinutes.default;
  const duration = formatQuestionWait(minutes, locale);
  return person !== null
    ? <>{formatMessage({ id: "actionCard.question.expiredLine" }, { person, duration, agent: agentName })}</>
    : <>{formatMessage({ id: "actionCard.question.expiredLineAnyone" }, { duration, agent: agentName })}</>;
}
