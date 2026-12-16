// RFC 082: a card message's copies carry the card's revision. The sync log's
// copy and the live update can cross, so every place that holds a card message
// (the conversation's rows, a thread's reply scope) keeps the newer revision:
// an older one never replaces it.

import { isMessageCardMetadata } from "@botiverse/raft-shared";

/** The card revision a message's actionMetadata carries, if it is a card message. */
export function messageCardRevision(actionMetadata: unknown): number | undefined {
  return isMessageCardMetadata(actionMetadata) ? actionMetadata.revision : undefined;
}

// `closed` reaches a person's client as `expired` (shared ACTION_CARD_STATES_SERVED_AS); it is listed for the day it is served as itself.
const TERMINAL_ACTION_CARD_STATES = new Set(["executed", "withdrawn", "expired", "closed"]);

function actionCardFacts(actionMetadata: unknown): { state: string; confirmationVersion: number | undefined } | undefined {
  if (!actionMetadata || typeof actionMetadata !== "object") return undefined;
  const candidate = actionMetadata as { kind?: unknown; state?: unknown; confirmationVersion?: unknown };
  if (candidate.kind !== "action-card" || typeof candidate.state !== "string") return undefined;
  const version = candidate.confirmationVersion;
  return { state: candidate.state, confirmationVersion: typeof version === "number" && Number.isFinite(version) ? version : undefined };
}

/**
 * True when `held` is an action card in a terminal state (`executed`, `withdrawn`, `expired`, `closed`) and `incoming` would regress it to a non-terminal state.
 * A card that reopened (the server raised its `confirmationVersion`, e.g. an agent approval card that showed unavailable and is pending again) is not a regression:
 * the incoming open copy is kept when both copies carry a version and the incoming one is strictly higher.
 * Same rule as the mobile App (mobile#6746, raft-message-sync-core isRegressingActionCardState). An equal or lower version, or a copy without one, is still refused.
 */
export function isRegressingActionCardState(held: unknown, incoming: unknown): boolean {
  const heldCard = actionCardFacts(held);
  const incomingCard = actionCardFacts(incoming);
  if (!heldCard || !incomingCard) return false;
  if (!TERMINAL_ACTION_CARD_STATES.has(heldCard.state) || TERMINAL_ACTION_CARD_STATES.has(incomingCard.state)) return false;
  const heldVersion = heldCard.confirmationVersion;
  const incomingVersion = incomingCard.confirmationVersion;
  const reopened = heldVersion !== undefined && incomingVersion !== undefined && heldVersion >= 0 && incomingVersion > heldVersion;
  return !reopened;
}

/** True when both copies are card revisions and the incoming one is older than the held one. */
export function isOlderCardRevision(held: number | undefined, incoming: number | undefined): boolean {
  return held !== undefined && incoming !== undefined && incoming < held;
}
