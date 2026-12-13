// "Submitted · Undo" (question-card spec §5.10): where a question card's
// submit was, while its answer waits to be sent (questionSubmitUndo.ts). No
// countdown: the wait is short and a number would only hurry the person.
//
// The Undo button takes focus when the row appears, if focus was in the form
// or had fallen to the page (the tapped radio, or the pressed submit, is
// disabled or gone while the answer waits). A key press is the rest of the
// one that submitted, and does nothing, when it repeats (a held Enter or
// Space) or comes within UNDO_SETTLE_MS of the row appearing, as does the
// second click of a double click on the submit (Undo takes its place, under
// the pointer); a single click or tap always counts (a person who clicks it
// means it). After Undo, focus returns to the form: its submit, else the
// question last answered (its chosen option, or a confirm's button).
//
// "Submitted" is said aloud through QuestionSubmitStatus, a polite live
// region mounted with the form and filled when the answer waits: a region
// mounted together with its text may not be announced. ("Not sent" is the
// form's banner, a live region: said once.)
//
// Closing the card without answering waits the same way (QuestionCardCloseControl):
// "Closed · Undo" where the card's × was, the same row with `said: "closed"`;
// after Undo, focus returns to the × (`returnFocus`).

import { useCallback, useRef } from "react";
import type { MouseEvent } from "react";
import { ignoreRepeatedKey } from "./actionCardChoice";
import { useIntl } from "react-intl";
import { Button } from "@botiverse/raft-ui";

/** How long after the row appears a press still belongs to the one that submitted. */
const UNDO_SETTLE_MS = 500;

/**
 * What waits for the Undo: an answer ("Submitted"), closing the card without one ("Closed"), or an
 * account-request card's Not now ("Skipped", mcpAccountRequestCard.tsx).
 */
type UndoableStep = "submitted" | "closed" | "skipped";
const STEP_LABEL = { submitted: "actionCard.question.submitted", closed: "actionCard.question.status.closed", skipped: "actionCard.mcpAccountRequest.skippedShort" } as const;

export function QuestionSubmittedUndo({ onUndo, scope, className, said = "submitted", returnFocus }: {
  onUndo: () => void;
  /** The form (or, closing, the card): focus comes from it, and goes back to it after Undo. */
  scope: { readonly current: HTMLElement | null };
  className?: string;
  said?: UndoableStep;
  /** The control that started it, back once undone: focus returns to it rather than into the form. */
  returnFocus?: { readonly current: HTMLElement | null };
}) {
  const { formatMessage } = useIntl();
  const shownAt = useRef(0);
  // As the button is drawn: when it appeared, and focus on it if focus was in the form or fell to the page.
  const buttonRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    shownAt.current = Date.now();
    const active = document.activeElement;
    if (!active || active === document.body || scope.current?.contains(active)) button.focus();
  }, [scope]);
  const undo = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    // Right after it appeared: a click a key made (detail 0: Enter, Space) or a double click's second
    // (detail 2+: the submit's place, under the pointer) is the press that submitted. A single click counts.
    if (event.detail !== 1 && Date.now() - shownAt.current < UNDO_SETTLE_MS) return;
    onUndo();
    // Once the form is answering again (enabled, its submit back), or the card's × is back.
    queueMicrotask(() => {
      if (returnFocus?.current) returnFocus.current.focus();
      else focusAfterUndo(scope.current);
    });
  }, [onUndo, returnFocus, scope]);
  return (
    // Undo is the step on "Submitted": an outline Button 8px after it, chip height (Kirby, #triage:#710 item 14).
    // It is drawn only while the answer waits, and goes (not greyed out) when the wait ends.
    <div className={`flex min-w-0 items-center gap-2 text-callout text-foreground-muted ${className ?? ""}`} data-question-submit-waiting="">
      <span>{formatMessage({ id: STEP_LABEL[said] })}</span>
      <Button ref={buttonRef} type="button" variant="outline" size="compact" className="shrink-0" onClick={undo} onKeyDown={ignoreRepeatedKey} data-question-submit-undo="">
        {formatMessage({ id: "actionCard.question.undo" })}
      </Button>
    </div>
  );
}

/** A polite live region, mounted with the form: says "Submitted" while the answer waits (or, with the card, "Closed" while its close does). */
export function QuestionSubmitStatus({ waiting, said = "submitted" }: { waiting: boolean; said?: UndoableStep }) {
  const { formatMessage } = useIntl();
  const text = waiting ? formatMessage({ id: STEP_LABEL[said] }) : "";
  return <span role="status" aria-live="polite" className="sr-only" data-question-submit-status="">{text}</span>;
}

function focusAfterUndo(scope: HTMLElement | null) {
  if (!scope) return;
  const submit = scope.querySelector<HTMLButtonElement>("[data-action-card-inline-submit], [data-action-card-form-submit]");
  if (submit && !submit.disabled) {
    submit.focus();
    return;
  }
  // A confirm's button (ActionCardChoiceField) is its question's answer, as a chosen radio is.
  const chosen = [...scope.querySelectorAll<HTMLElement>("[role='radio'][aria-checked='true'], [role='checkbox'][aria-checked='true'], [data-action-card-choice-confirm][aria-pressed='true']")].at(-1);
  (chosen ?? scope.querySelector<HTMLElement>("[role='radio'], [role='checkbox'], [data-action-card-choice-confirm]"))?.focus();
}
