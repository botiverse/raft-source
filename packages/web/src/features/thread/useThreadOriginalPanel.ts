import { useCallback, useEffect, useState } from "react";
import type { RefObject } from "react";

/**
 * Whether the thread head's pull-down (ThreadOriginalPullDown) is open, and its setter. Keyed by the thread: another
 * thread's never shows here, and leaving a thread (Back/Forward included) closes it, so coming back never reopens
 * it. Closed for good when the first message is back in view, and when the reader starts scrolling the replies.
 */
export function useThreadOriginalPanel(
  conversationKey: string | null,
  parentOutOfView: boolean,
  repliesRef: RefObject<HTMLElement | null>,
): [boolean, (open: boolean) => void] {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const open = openKey !== null && openKey === conversationKey && parentOutOfView;
  const setOpen = useCallback((next: boolean) => setOpenKey(next ? conversationKey : null), [conversationKey]);
  const close = useCallback(() => setOpenKey(null), []);
  // State adjusted while rendering, no effect.
  if (openKey !== null && (!parentOutOfView || openKey !== conversationKey)) setOpenKey(null);
  useCloseOnRepliesScroll(repliesRef, open, close);
  return [open, setOpen];
}

/**
 * The reader starting to scroll the replies closes the pull-down (a wheel or a finger moving on them; an arriving
 * message does not), as the task details' does.
 */
function useCloseOnRepliesScroll(regionRef: RefObject<HTMLElement | null>, open: boolean, onClose: () => void) {
  useEffect(() => {
    const region = regionRef.current;
    if (!open || !region) return;
    region.addEventListener("wheel", onClose, { passive: true });
    region.addEventListener("touchmove", onClose, { passive: true });
    return () => {
      region.removeEventListener("wheel", onClose);
      region.removeEventListener("touchmove", onClose);
    };
  }, [onClose, open, regionRef]);
}
