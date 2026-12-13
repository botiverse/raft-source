export const OVERLAY_PORTAL_SELECTOR = "[data-raft-ui-overlay]";
const OPEN_SURFACE_SELECTOR = "[data-open], [data-ending-style], [data-slot='toast']";

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function intersects(a: Box, b: Box): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/**
 * A dragged item's floating copy (raft-ui DragLift: a tab, a rail place, a side section). It follows the pointer
 * anywhere, and the drop shade under it is drawn in the panes, so while one is up every native view counts as
 * covered: the copy and the shade are never drawn under a page, and the pointer reaches the pane (not the page) to
 * drop (#proj-workspace:4a79be72 msg 192a1b9a).
 */
const DRAG_LIFT_SELECTOR = "[data-slot='drag-lift']";

/**
 * Whether an open raft-ui overlay's surface overlaps `target` (an overlay containing `target` itself does not count),
 * or anything is being dragged.
 */
export function overlayCovers(target: Element, doc: Document = target.ownerDocument): boolean {
  const box = target.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return false;
  if (doc.querySelector(DRAG_LIFT_SELECTOR)) return true;
  for (const portal of doc.querySelectorAll(OVERLAY_PORTAL_SELECTOR)) {
    if (portal.contains(target)) continue;
    for (const surface of portal.querySelectorAll(OPEN_SURFACE_SELECTOR)) {
      const rect = surface.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && intersects(rect, box)) return true;
    }
  }
  return false;
}

const TOAST_SELECTOR = "[data-slot='toast']";

/**
 * Whether what covers `target` now is toasts only: at least one open raft-ui surface overlaps it, every one that does
 * is (part of) a toast, and nothing is dragged. A toast is not modal and has no outside press, so a press in the
 * covered page's place is the person going back to that page: the toasts over it go (useNativeViewPlaceholder.ts).
 */
export function onlyToastsCover(target: Element, doc: Document = target.ownerDocument): boolean {
  const box = target.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return false;
  if (doc.querySelector(DRAG_LIFT_SELECTOR)) return false;
  let toasts = false;
  for (const portal of doc.querySelectorAll(OVERLAY_PORTAL_SELECTOR)) {
    if (portal.contains(target)) continue;
    for (const surface of portal.querySelectorAll(OPEN_SURFACE_SELECTOR)) {
      const rect = surface.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || !intersects(rect, box)) continue;
      if (!surface.closest(TOAST_SELECTOR)) return false;
      toasts = true;
    }
  }
  return toasts;
}
