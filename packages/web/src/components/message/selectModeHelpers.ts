import { useCallback, useRef } from "react";
import type { RefObject } from "react";
import { useSelectionStore } from "../../store/selectionStore";
import { useFocusRestore } from "../../hooks/useFocusRestore";

/**
 * The room the floating toolbar takes at the bottom of the conversation: its
 * height, a head's (`--header-height`: 44px with a mouse, 56px by touch), plus
 * the 12px and safe area SelectionToolbarDock floats it by. Set on the message list's
 * positioned container while select mode is on there, so the controls that
 * float over the list's bottom (the agent typing line, the jump pills) sit
 * above the toolbar instead of under it.
 */
export const SELECT_MODE_LIST_RESERVE_CLASS = "[--select-mode-reserve:calc(var(--header-height)+12px+env(safe-area-inset-bottom,0px))]";

/**
 * Ends the selection, and returns focus if it was lost with the toolbar (×
 * or Esc: the toolbar unmounts and focus would fall to <body>): to the
 * composer, back in the toolbar's place; without one (read only, a thread
 * you can't reply in), to the message the selection started on; if that
 * isn't on screen, to the conversation's message list. Focus that is
 * somewhere real stays put (useFocusRestore, a frame later: the composer has
 * mounted in the toolbar's place, and one that focuses itself has done so).
 *
 * `containerRef` is the conversation: its composer, rows and scroller.
 */
export function useExitSelectionReturningFocus(containerRef: RefObject<HTMLElement | null> | undefined): () => void {
  const originRef = useRef<string | null>(null);
  const restore = useFocusRestore(() => {
    const container = containerRef?.current;
    if (!container?.isConnected) return null;
    const composerInput = container.querySelector<HTMLElement>('[data-slot="composer-root"] textarea');
    if (composerInput) return composerInput;
    const originId = originRef.current;
    const originBody = originId
      ? container.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(originId)}"]`)
      : null;
    // The row takes focus only from script (tabIndex -1), as a located
    // message does (raft-ui MessageItem, focus ring).
    const target = originBody?.closest<HTMLElement>('[data-slot="message-item"]')
      ?? container.querySelector<HTMLElement>('[data-testid="message-scroller"], [data-testid="thread-message-scroller"]');
    if (target && !target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    return target;
  }, { preventScroll: true });
  return useCallback(() => {
    const { originId, exit } = useSelectionStore.getState();
    originRef.current = originId;
    exit();
    restore();
  }, [restore]);
}
