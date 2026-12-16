import { ACTION_CARD_CONFIRMATION_VERSION_MISMATCH_ERROR_CODE, ACTION_CARD_CONFIRMATION_VERSION_MISMATCH_STATUS } from "@botiverse/raft-shared";
import type { ActionCardMetadata } from "@botiverse/raft-shared";

/**
 * The card as it is now, from a press refused because this client drew an
 * older version of it (409 CONFIRMATION_VERSION_MISMATCH: reopened, or
 * confirmed again, since): any card type, to redraw from so the person checks
 * it and presses again. Never pressed again for them. Null for any other
 * failure, and for a mismatch that came without the card (not theirs to see,
 * or an older server).
 */
export function readActionCardStaleVersionRefusal(err: unknown): ActionCardMetadata | null {
  const response = (err as { response?: { status?: number; data?: unknown } } | null)?.response;
  const data = response?.data as { errorCode?: unknown; code?: unknown; metadata?: ActionCardMetadata } | undefined;
  const code = data?.errorCode ?? data?.code;
  return response?.status === ACTION_CARD_CONFIRMATION_VERSION_MISMATCH_STATUS
    && code === ACTION_CARD_CONFIRMATION_VERSION_MISMATCH_ERROR_CODE
    && data?.metadata?.kind === "action-card"
    ? data.metadata
    : null;
}
