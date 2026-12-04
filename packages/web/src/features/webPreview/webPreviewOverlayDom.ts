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

/** Whether an open raft-ui overlay's surface overlaps `target` (an overlay containing `target` itself does not count). */
export function overlayCovers(target: Element, doc: Document = target.ownerDocument): boolean {
  const box = target.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return false;
  for (const portal of doc.querySelectorAll(OVERLAY_PORTAL_SELECTOR)) {
    if (portal.contains(target)) continue;
    for (const surface of portal.querySelectorAll(OPEN_SURFACE_SELECTOR)) {
      const rect = surface.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && intersects(rect, box)) return true;
    }
  }
  return false;
}
