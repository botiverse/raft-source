// The × that closes a question card without answering (questionCardClose.ts),
// at the end of the card's header: a row action (raft-ui Button `icon-sm`
// through CloseButton: 28px with every pointer, its hit area reaching 44px),
// always shown to who may close, never on hover only. Its name and tooltip
// are "Close". Pressed, "Closed · Undo" takes its place while the close waits
// (QuestionSubmittedUndo, as an answer's "Submitted · Undo"): Undo takes focus,
// and gives it back to the × when pressed. "Closed" is said aloud through the
// live region, mounted with the ×.

import { useRef } from "react";
import type { RefObject } from "react";
import { useIntl } from "react-intl";
import { X } from "lucide-react";
import CloseButton from "../ui/CloseButton";
import Tooltip from "../ui/Tooltip";
import type { QuestionCardClose } from "./questionCardClose";
import { QuestionSubmitStatus, QuestionSubmittedUndo } from "./QuestionSubmittedUndo";

export function QuestionCardCloseControl({ close, scope }: {
  close: QuestionCardClose;
  /** The card: Undo takes focus when focus was in it or fell to the page. */
  scope: RefObject<HTMLElement | null>;
}) {
  const { formatMessage } = useIntl();
  const closeRef = useRef<HTMLButtonElement>(null);
  if (!close.canClose) return null;
  return (
    <>
      {close.waiting ? (
        <QuestionSubmittedUndo said="closed" onUndo={close.undo} scope={scope} returnFocus={closeRef} className="-my-1 shrink-0" />
      ) : (
        <Tooltip content={formatMessage({ id: "common.close" })}>
          <CloseButton
            ref={closeRef}
            size="icon-sm"
            className="-me-1 -mb-px shrink-0"
            onClick={close.start}
            disabled={close.disabled}
            data-action-card-close=""
            data-select-screenshot-action-control="true"
          >
            <X aria-hidden="true" />
          </CloseButton>
        </Tooltip>
      )}
      <QuestionSubmitStatus said="closed" waiting={close.waiting} />
    </>
  );
}
