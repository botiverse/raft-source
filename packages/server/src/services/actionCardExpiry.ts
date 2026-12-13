// A card prepared more than ACTION_CARD_EXPIRY_MS ago (30 days,
// #proj-apps:#40) can no longer be completed by a press that causes the
// effect: execute and its forms, a feedback card's send, and reconfirm refuse
// it with 409 ACTION_CARD_EXPIRED before anything is written or sent.
// mark-executed is never refused: it records what a dialog already did with
// the clicker's own permissions. Reads serve the deadline (`expiresAt`) on
// every prepared card, `state: "expired"` once a 30-day card is past it, and
// `answererCanClose` on a question card that can still be answered (past its
// `expiresAt` too: a question card's expiry is soft, #triage:#763);
// nothing is stored, the row stays `prepared`. Within a day of its deadline
// the sweep tells the card's agent it expired, once (sweepExpiredActionCards;
// its only write is the ACTION_CARD_EXPIRY_ANNOUNCED_KEY marker). An exempt type keeps its own
// rule (shared isActionCardExpiryExempt). Its own module so actionCardsService
// and actionCardConversionService can both use it without importing each
// other.

import {
  ACTION_CARD_EXPIRED_ERROR_CODE,
  ACTION_CARD_EXPIRY_MS,
  actionCardExpiresAt,
  isActionCardExpiryExempt,
  isActionCardPastExpiry,
} from "@botiverse/raft-shared";

/** "2026-10-31 09:30 UTC": the server knows no viewer's time zone or locale. */
function expiryForMessage(expiresAt: string): string {
  return `${expiresAt.slice(0, 10)} ${expiresAt.slice(11, 16)} UTC`;
}

/** 409 ACTION_CARD_EXPIRED; the routes send `{ error, errorCode }`, as for every card refusal. */
export class ActionCardExpiredError extends Error {
  readonly status = 409 as const;
  readonly code = ACTION_CARD_EXPIRED_ERROR_CODE;

  constructor(readonly expiresAt: string) {
    super(`This request expired on ${expiryForMessage(expiresAt)}. Ask the agent to send a new request.`);
    this.name = "ActionCardExpiredError";
  }
}

/** Throws ActionCardExpiredError for a card past its 30 days; `createdAt` is action_cards.created_at, when it was prepared. */
export function assertActionCardNotExpired(card: { actionType: string; createdAt: Date }): void {
  if (!isActionCardPastExpiry(card)) return;
  throw new ActionCardExpiredError(new Date(card.createdAt.getTime() + ACTION_CARD_EXPIRY_MS).toISOString());
}

/** What a read knows of a card's row: when it was prepared, and who asked (a person's plan:upgrade has its own deadline). */
export interface ActionCardPreparedFacts {
  createdAt: Date;
  requesterUserId: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The marker the 30-day sweep (actionCardsService.sweepExpiredActionCards)
 * stores in the carrier's `action_metadata` once it has told the card's
 * agent that the card expired: when, as an ISO time. It is the sweep's claim,
 * so the agent is told once across replicas and restarts. Stored only, never
 * served (servedActionCardMetadata drops it), so it is not an
 * ActionCardMetadata key.
 */
export const ACTION_CARD_EXPIRY_ANNOUNCED_KEY = "expiryAnnouncedAt";

function withoutExpiryAnnouncement<T extends Record<string, unknown>>(metadata: T): T {
  if (!Object.hasOwn(metadata, ACTION_CARD_EXPIRY_ANNOUNCED_KEY)) return metadata;
  const served = { ...metadata };
  delete served[ACTION_CARD_EXPIRY_ANNOUNCED_KEY];
  return served;
}

/**
 * Action-card metadata as a client is served it: a `prepared` card with its
 * deadline (`expiresAt`, shared actionCardExpiresAt), a 30-day card past
 * it as `expired`, and a question card that can still be answered as
 * `answererCanClose` (whoever may answer it may close it instead:
 * actionCardsService.closeQuestionCard), past its `expiresAt` too: its expiry
 * is soft (#triage:#763), so it stays answerable and closable.
 * Only for responses and broadcasts, never for what is
 * stored: reconfirm stores what withStoredActionCardSpec returns, so this is
 * applied after that, where a card is served. The sweep's stored marker
 * (ACTION_CARD_EXPIRY_ANNOUNCED_KEY) is never served. Pure; anything else is
 * returned as is.
 */
export function servedActionCardMetadata<T>(stored: T, card: ActionCardPreparedFacts | undefined, now: number = Date.now()): T {
  if (!isRecord(stored) || stored.kind !== "action-card") return stored;
  const metadata = withoutExpiryAnnouncement(stored);
  if (!card || metadata.state !== "prepared") return metadata;
  const action = metadata.action;
  if (!isRecord(action) || typeof action.type !== "string") return metadata;
  const type = action.type;
  const expiresAt = actionCardExpiresAt({ action: { ...action, type }, requesterUserId: card.requesterUserId, createdAt: card.createdAt });
  const past = expiresAt !== null && now > Date.parse(expiresAt);
  const answererCanClose = type === "question:ask" ? { answererCanClose: true } : null;
  if (!expiresAt) return answererCanClose ? { ...metadata, ...answererCanClose } : metadata;
  return { ...metadata, expiresAt, ...(past && !isActionCardExpiryExempt(type) ? { state: "expired" } : {}), ...answererCanClose };
}
