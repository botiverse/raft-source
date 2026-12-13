import { useCallback, useSyncExternalStore } from "react";
import type { RefObject } from "react";

import { overlayCovers } from "./webPreviewOverlayDom";

export { OVERLAY_PORTAL_SELECTOR, overlayCovers } from "./webPreviewOverlayDom";

/**
 * The overlay rule of the desktop web preview view: the shell's native view
 * always draws above the page, so a raft-ui popover, menu, select, tooltip,
 * preview card, dialog, drawer, lightbox or toast that overlaps the panel's
 * placeholder would be hidden under it. While one does, the panel hides the
 * view and shows a still of the page in its place, then shows the view again.
 *
 * How it is found: raft-ui marks the portal container of every overlay with
 * `data-raft-ui-overlay` (its isInsideOverlay contract). An overlay counts
 * while something in that container is open or closing (Base UI's
 * `data-open` / `data-ending-style`, or a toast) and its box intersects the
 * placeholder's. A document-level MutationObserver (nodes added or removed,
 * those attributes) re-checks on the next frame, and once more shortly after
 * (a popup is positioned after it mounts). Overlays not drawn by raft-ui
 * (an app's own createPortal) are not seen. While anything is dragged (a
 * raft-ui DragLift is up), every view counts as covered.
 */
/** The second look, after the overlay's positioner has placed it. */
const SETTLE_RECHECK_MS = 120;

/**
 * Whether an open raft-ui overlay overlaps the element in `ref` (re-checked
 * as overlays open, move and close): an external store over the document,
 * read with useSyncExternalStore.
 */
export function useOverlayCovers(ref: RefObject<Element | null>): boolean {
  const subscribe = useCallback((onChange: () => void) => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
    let frame = 0;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const notify = () => {
      frame = 0;
      onChange();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(notify);
      clearTimeout(settle);
      settle = setTimeout(notify, SETTLE_RECHECK_MS);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-open", "data-ending-style", "data-raft-ui-overlay"],
    });
    // On first render ref.current was null so read() returned false; check right after mount if already covered.
    if (ref.current && overlayCovers(ref.current)) onChange();
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      clearTimeout(settle);
    };
  }, [ref]);
  const read = useCallback(() => (ref.current ? overlayCovers(ref.current) : false), [ref]);
  return useSyncExternalStore(subscribe, read, () => false);
}
