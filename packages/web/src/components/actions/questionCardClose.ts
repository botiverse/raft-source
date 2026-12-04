// Closing a question card without answering it (`question:ask`): whoever may
// answer an open card may close it instead. The server decides who that is
// (POST /actions/:id/close runs the answer's own check) and says whether it
// offers closing at all: `answererCanClose` on the card it serves, absent from a
// server that predates it, so this build never shows a control that would
// fail. A card goes to a whole channel in one payload, so `answererCanClose` is not
// per viewer: the control is for a viewer the card's own access check lets
// answer (useActionCardAccess), as its submit is.
//
// The close waits for the same Undo as an answer (questionSubmitUndo.ts):
// QUESTION_SUBMIT_UNDO_MS on this device with "Closed · Undo" where the × was,
// then one request; Undo sends nothing. Leaving or hiding the page sends it at
// once as a request that outlives the page. A card that ended meanwhile
// (answered, withdrawn, expired) is not closed: nothing is sent.

import { useCallback, useMemo } from "react";
import { useIntl } from "react-intl";
import type { ActionCardMetadata, ActionCardState } from "@botiverse/raft-shared";
import api from "../../api/client";
import { readActionCardFormSubmitFailure } from "./actionCardCommon";
import type { ActionCardMutationResponse } from "./actionCardCommon";
import { postActionCardKeepalive } from "./actionCardKeepaliveExecute";
import { useUndoableSubmit } from "./questionSubmitUndo";

/**
 * Ends the card `closed`; its agent is told. `leaving`: the page is going
 * away, so a request that outlives it. A card that already ended is refused
 * by how it ended; answered, with the card (409 ALREADY_EXECUTED, as a form's).
 */
export async function closeQuestionCard(messageId: string, leaving = false): Promise<ActionCardMutationResponse> {
  if (leaving) return postActionCardKeepalive(messageId, "close", {}, () => closeQuestionCard(messageId));
  const { data } = await api.post<ActionCardMutationResponse>(`/actions/${messageId}/close`);
  return data;
}

export interface QuestionCardClose {
  /** Whether this viewer is shown the control: the card's server offers closing, and they may answer it now. */
  canClose: boolean;
  /** Whether a close is waiting for its Undo. */
  waiting: boolean;
  start: () => void;
  undo: () => void;
}

export function useQuestionCardClose({ messageId, metadata, canAnswer, latestState, applyMutation, setError }: {
  messageId: string;
  metadata: ActionCardMetadata;
  /** Whether this viewer may answer the card now (the person asked, the card open). */
  canAnswer: boolean;
  /** The card's state as last drawn, read when the wait ends. */
  latestState: { readonly current: ActionCardState };
  applyMutation: (out: ActionCardMutationResponse) => void;
  setError: (message: string | null) => void;
}): QuestionCardClose {
  const { formatMessage } = useIntl();
  const canClose = metadata.action.type === "question:ask" && metadata.answererCanClose === true && canAnswer;
  const send = useCallback(async (_close: true, leaving: boolean) => {
    if (latestState.current !== "prepared") return;
    setError(null);
    try {
      applyMutation(await closeQuestionCard(messageId, leaving));
    } catch (err) {
      const failure = readActionCardFormSubmitFailure(err, formatMessage({ id: "actionCard.executeFailed" }));
      // Answered first: the card says who. Any other refusal in the server's words (withdrawn, expired, closed from another tab).
      if (failure.kind === "already_executed") applyMutation({ messageId, metadata: failure.metadata });
      else if (failure.kind === "failed") setError(failure.message);
    }
  }, [applyMutation, formatMessage, latestState, messageId, setError]);
  const { waiting, start, undo } = useUndoableSubmit(send, true, canClose);
  const startClose = useCallback(() => start(true), [start]);
  return useMemo(() => ({ canClose, waiting, start: startClose, undo }), [canClose, startClose, undo, waiting]);
}
