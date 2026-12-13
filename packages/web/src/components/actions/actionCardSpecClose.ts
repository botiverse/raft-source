// A spec Button whose action is `close` (action-card.v1 schemaVersion 11,
// capability close.v1): end the card without doing what it asks, in the words
// of the Button's own label (Decline, Not now, ...). The server decides by the
// card's type what that means and who may (POST /actions/:id/close, no body);
// the frame shows the button only to a viewer its access check
// (useActionCardAccess) lets act on the card.
//
// The press waits for the same Undo as a question card's × (questionCardClose.ts,
// questionSubmitUndo.ts): "Closed · Undo" where the button was for
// QUESTION_SUBMIT_UNDO_MS, then one request; Undo sends nothing. Leaving or
// hiding the page sends it at once as a request that outlives the page
// (postActionCardKeepalive), as the contract asks of a client that waits. A
// card that is no longer open when the wait ends is not closed: nothing is sent.
//
// What the server answers:
// - 200: the card as it is now, drawn. `alreadyEnded`: it had already ended
//   (by anyone, any way); the card says how, and nothing of this press's own
//   is said (Tenny, #proj-apps:#144).
// - 403: this viewer may not; the server's sentence, and the button is no
//   longer offered on this card.
// - 409: the card is frozen (a move of its conversation holds it) or its type
//   has no close; the server's sentence, and the card is read again.

import { useCallback, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import type { ActionCardMetadata, ActionCardState } from "@botiverse/raft-shared";
import api from "../../api/client";
import { apiErrorStatus } from "../externalInvite/externalInviteAccept";
import { actionCardErrorText, readActionCardFormSubmitFailure } from "./actionCardCommon";
import type { ActionCardMutationResponse } from "./actionCardCommon";
import { closeActionCard } from "./questionCardClose";
import { useUndoableSubmit } from "./questionSubmitUndo";

/**
 * The card as the server has it now (`GET /messages/context/:id`, the message
 * alone); null when it is not there or carries no card.
 */
export async function rereadActionCard(messageId: string, channelId: string): Promise<ActionCardMetadata | null> {
  const { data } = await api.get<{ messages?: Array<{ id?: string; actionMetadata?: unknown }>; targetMessageId?: string }>(
    `/messages/context/${messageId}`,
    { params: { channelId, before: 0, after: 0 } },
  );
  const targetId = data?.targetMessageId ?? messageId;
  const metadata = data?.messages?.find((message) => message.id === targetId)?.actionMetadata as ActionCardMetadata | undefined;
  return metadata?.kind === "action-card" ? metadata : null;
}

export interface ActionCardSpecClose {
  /** The spec Button whose close waits for its Undo; null: none. */
  waitingId: string | null;
  /** The server refused this viewer a close (403): the card no longer offers it. */
  refused: boolean;
  start: (buttonId: string) => void;
  undo: () => void;
}

export function useActionCardSpecClose({ messageId, channelId, enabled, latestState, applyMutation, setError }: {
  messageId: string;
  channelId: string;
  /** Whether this viewer may press a close now (the frame's access check, the card open). */
  enabled: boolean;
  /** The card's state as last drawn, read when the wait ends. */
  latestState: { readonly current: ActionCardState };
  applyMutation: (out: ActionCardMutationResponse) => void;
  setError: (message: string | null) => void;
}): ActionCardSpecClose {
  const { formatMessage } = useIntl();
  const [refused, setRefused] = useState(false);
  const [pressedId, setPressedId] = useState<string | null>(null);
  const send = useCallback(async (_buttonId: string, leaving: boolean) => {
    if (latestState.current !== "prepared") return;
    setError(null);
    try {
      applyMutation(await closeActionCard(messageId, leaving));
    } catch (err) {
      const failure = readActionCardFormSubmitFailure(err, formatMessage({ id: "actionCard.executeFailed" }));
      // A server before schemaVersion 11 refuses a card answered meanwhile with the card: drawn, as a 200 alreadyEnded is;
      // so is one withdrawn or closed meanwhile (CARD_WITHDRAWN / CARD_CLOSED), though this server answers alreadyEnded there.
      if (failure.kind === "already_executed" || failure.kind === "ended") {
        applyMutation({ messageId, metadata: failure.metadata });
        return;
      }
      setError(actionCardErrorText(err, formatMessage({ id: "actionCard.executeFailed" })));
      const status = apiErrorStatus(err);
      if (status === 403) setRefused(true);
      if (status === 409) {
        // Frozen, or a type with no close: the card as the server has it now (frozen, it says so).
        try {
          const metadata = await rereadActionCard(messageId, channelId);
          if (metadata) applyMutation({ messageId, metadata });
        } catch {
          // The sentence stands; `message:updated` brings the card when it changes.
        }
      }
    }
  }, [applyMutation, channelId, formatMessage, latestState, messageId, setError]);
  const { waiting, start, undo } = useUndoableSubmit(send, true, enabled);
  const startClose = useCallback((buttonId: string) => {
    setPressedId(buttonId);
    start(buttonId);
  }, [start]);
  const waitingId = waiting ? pressedId : null;
  return useMemo(() => ({ waitingId, refused, start: startClose, undo }), [refused, startClose, undo, waitingId]);
}
