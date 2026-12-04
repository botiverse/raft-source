import { useEffect, useRef } from "react";
import type { RefObject } from "react";

import { useOwnerDocument } from "../../utils/ownerDocument";
import { consumeDismissingTouch } from "./useMessageTouchTaps";

/** What a press on the bar itself, or on the reaction that opened it, lands on: not outside. */
const REACTION_BAR_PARTS = "[data-message-affordance='reaction'], [data-message-affordance='reaction-picker']";

/**
 * A message's quick-reaction bar (MessageItem): while `open`, a press outside it closes it. Its only
 * outside-press path (the Popover's own is cancelled, cancelUnmanagedPopoverDismiss), so it listens
 * on the document the message is drawn in: an object window's own (a Chat or Thread window), whose
 * presses never reach the main window's document.
 *
 * `tapOpenedAt`: when a double tap opened the bar. For `shieldMs` after that, only a finger closes
 * it (the mouse events the browser derives from the taps must not).
 */
export function useReactionBarPressOutside(open: boolean, close: () => void, tapOpenedAt: RefObject<number>, shieldMs: number): void {
  const doc = useOwnerDocument();
  const latest = useRef(close);
  useEffect(() => {
    latest.current = close;
  });
  useEffect(() => {
    if (!open) return;
    const pressed = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.(REACTION_BAR_PARTS)) return;
      if (event.pointerType !== "touch" && Date.now() - tapOpenedAt.current < shieldMs) return;
      // A finger outside the bar only closes it: no tap on the message, link
      // or composer under it. A mouse press keeps its own action.
      consumeDismissingTouch(event);
      latest.current();
    };
    doc.addEventListener("pointerdown", pressed, true);
    return () => {
      doc.removeEventListener("pointerdown", pressed, true);
    };
  }, [open, doc, tapOpenedAt, shieldMs]);
}
