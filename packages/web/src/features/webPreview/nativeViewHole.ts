/**
 * The hole the app's page cuts in its own layers over a native view's
 * placeholder while the shell has raised the page above the view
 * (apps/desktop main/pageRaise.ts, a bridge that says `raisesPage`): the
 * page then draws over the live browser page, so everything of the app
 * under the overlay must let it through there.
 *
 * What paints there: html, body and #root's backgrounds and the app inside
 * #root. While a hole is open html and body paint none
 * (`data-native-view-hole`, index.css) and #root is masked out over each
 * placeholder. raft-ui's overlays portal to the body, outside #root, so the
 * toast, menu or dialog that covers the placeholder is never cut.
 */

const HOLE_ATTRIBUTE = "data-native-view-hole";
const FULL = "linear-gradient(#000 0 0)";

export interface NativeViewHole {
  /** Follows the placeholder's box (a resize, a scroll). */
  update(): void;
  /** The page paints over the placeholder again. */
  close(): void;
}

const open = new Map<Document, Set<HTMLElement>>();

function apply(doc: Document): void {
  const root = doc.getElementById("root");
  const placeholders = [...(open.get(doc) ?? [])].filter((element) => element.isConnected);
  const boxes = placeholders.map((element) => element.getBoundingClientRect()).filter((box) => box.width > 0 && box.height > 0);
  if (!root || boxes.length === 0) {
    doc.documentElement.removeAttribute(HOLE_ATTRIBUTE);
    if (root) for (const property of ["mask-image", "mask-position", "mask-size", "mask-repeat", "mask-composite"]) root.style.removeProperty(property);
    return;
  }
  const origin = root.getBoundingClientRect();
  // The whole of #root, less each placeholder's box (one more layer each, excluded from the ones before).
  root.style.setProperty("mask-image", [FULL, ...boxes.map(() => FULL)].join(", "));
  root.style.setProperty("mask-position", ["0 0", ...boxes.map((box) => `${box.left - origin.left}px ${box.top - origin.top}px`)].join(", "));
  root.style.setProperty("mask-size", ["100% 100%", ...boxes.map((box) => `${box.width}px ${box.height}px`)].join(", "));
  root.style.setProperty("mask-repeat", "no-repeat");
  root.style.setProperty("mask-composite", "exclude");
  doc.documentElement.setAttribute(HOLE_ATTRIBUTE, "");
}

/** Cuts the hole over `placeholder` (in its own document) until `close`. */
export function openNativeViewHole(placeholder: HTMLElement): NativeViewHole {
  const doc = placeholder.ownerDocument;
  let placeholders = open.get(doc);
  if (!placeholders) open.set(doc, (placeholders = new Set()));
  placeholders.add(placeholder);
  apply(doc);
  let closed = false;
  return {
    update: () => {
      if (!closed) apply(doc);
    },
    close: () => {
      if (closed) return;
      closed = true;
      placeholders.delete(placeholder);
      if (placeholders.size === 0) open.delete(doc);
      apply(doc);
    },
  };
}
