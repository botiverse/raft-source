import { ACTION_CARD_ENDED_ERROR_CODES, ACTION_CARD_ENDED_STATUS } from "@botiverse/raft-shared";
import type { ActionCardMetadata } from "@botiverse/raft-shared";

/**
 * The card a press found ended without running (409 CARD_WITHDRAWN: its
 * agent withdrew it; 409 CARD_CLOSED: a person closed it), as the refusal
 * carries it, to redraw the card from; null for any other failure. Not a
 * success: the caller shows no success, the card says how it ended.
 */
export function readActionCardEndedRefusal(err: unknown): ActionCardMetadata | null {
  const response = (err as { response?: { status?: number; data?: unknown } } | null)?.response;
  const data = response?.data as { errorCode?: unknown; code?: unknown; metadata?: ActionCardMetadata } | undefined;
  const code = data?.errorCode ?? data?.code;
  const ended = code === ACTION_CARD_ENDED_ERROR_CODES.withdrawn || code === ACTION_CARD_ENDED_ERROR_CODES.closed;
  return response?.status === ACTION_CARD_ENDED_STATUS && ended && data?.metadata?.kind === "action-card" ? data.metadata : null;
}
