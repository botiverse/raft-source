// Keyboard Tab order for the shared fixed iframe host layer (#proj-workspace:#470 follow-up, #478).
//
// A hosted entry lives in `<FrameHostLayer>`, the workspace row's last child, while its slot sits in a panel or tab
// body. Left alone, sequential focus would reach a hosted iframe only after everything else in the row, and never
// between what comes before and after its slot. Focus guards (zero-size, tabindex 0) put it back in document order:
//
// - the slot's guards ("slot-enter" first in the slot, "slot-exit" last) forward focus into the entry: Tab onto
//   "slot-enter" focuses the entry's first tabbable (the iframe), Shift+Tab onto "slot-exit" its last;
// - the entry's guards ("entry-start" first in the entry, "entry-end" last) forward focus back out: Shift+Tab off
//   the entry's first tabbable lands on "entry-start" and goes to what precedes the slot, Tab off its last lands on
//   "entry-end" and goes to what follows the slot;
// - an entry guard reached from outside the entry (sequential focus arriving at the layer itself) skips the layer:
//   the entry is only reachable through its slot.
//
// Pure DOM helpers, no React, no store.

export const FRAME_FOCUS_GUARD_ATTR = "data-frame-focus-guard";
export type FrameFocusGuardKind = "slot-enter" | "slot-exit" | "entry-start" | "entry-end";

const TABBABLE_CANDIDATES = [
  "a[href]",
  "area[href]",
  "button",
  "input:not([type='hidden'])",
  "select",
  "textarea",
  "iframe:not([data-porthole-door])",
  "object",
  "embed",
  "summary",
  "audio[controls]",
  "video[controls]",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]",
].join(",");

function isRendered(element: HTMLElement): boolean {
  const candidate = element as HTMLElement & { checkVisibility?: (options?: { visibilityProperty?: boolean }) => boolean };
  if (typeof candidate.checkVisibility === "function") return candidate.checkVisibility({ visibilityProperty: true });
  const view = element.ownerDocument.defaultView;
  return !view || view.getComputedStyle(element).visibility !== "hidden";
}

/**
 * Whether sequential focus navigation stops at `element` (document order; a positive tabindex is treated as 0):
 * a candidate that isn't disabled, has no negative tabindex, isn't inside `inert` or `hidden`, and is rendered.
 */
export function isTabbable(element: Element): element is HTMLElement {
  if (typeof (element as HTMLElement).focus !== "function") return false;
  if (!element.matches(TABBABLE_CANDIDATES)) return false;
  if (element.matches(":disabled")) return false;
  const tabindex = element.getAttribute("tabindex");
  if (tabindex !== null && Number.parseInt(tabindex, 10) < 0) return false;
  if (element.closest("[inert],[hidden]")) return false;
  return isRendered(element as HTMLElement);
}

/** The tabbables inside a hosted entry, in document order, its own guards left out. */
export function entryTabbables(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll(TABBABLE_CANDIDATES)).filter(
    (element): element is HTMLElement => !element.hasAttribute(FRAME_FOCUS_GUARD_ATTR) && isTabbable(element),
  );
}

/** The slot element that currently holds hosted entry `id` (not one showing "claimed elsewhere"), if any. */
export function claimedSlotElement(doc: Document, id: string): HTMLElement | null {
  for (const slot of Array.from(doc.querySelectorAll<HTMLElement>("[data-frame-slot]"))) {
    if (slot.getAttribute("data-frame-slot") === id && !slot.hasAttribute("data-frame-slot-claimed-elsewhere")) return slot;
  }
  return null;
}

/** A slot's own guard of `kind` ("slot-enter" or "slot-exit"). */
export function slotGuard(slot: HTMLElement | null, kind: "slot-enter" | "slot-exit"): HTMLElement | null {
  if (!slot) return null;
  for (const child of Array.from(slot.children)) {
    if (child.getAttribute(FRAME_FOCUS_GUARD_ATTR) === kind) return child as HTMLElement;
  }
  return null;
}

/**
 * Focuses the tabbable that follows (`"next"`) or precedes (`"previous"`) `from` in document order, outside the
 * frame host layer (an entry is reached through its slot's guards, never at the layer's own place). Returns false
 * when there is none (the end of the document: focus stays where it is).
 */
export function focusBeyond(from: Element, direction: "next" | "previous"): boolean {
  const doc = from.ownerDocument;
  const candidates = Array.from(doc.body.querySelectorAll(TABBABLE_CANDIDATES)).filter(
    (element): element is HTMLElement => element !== from && !element.closest("[data-frame-host-layer]") && isTabbable(element),
  );
  let target: HTMLElement | null = null;
  if (direction === "next") {
    target = candidates.find((element) => {
      const position = from.compareDocumentPosition(element);
      return (position & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && (position & Node.DOCUMENT_POSITION_CONTAINED_BY) === 0;
    }) ?? null;
  } else {
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const element = candidates[index]!;
      // An ancestor of `from` precedes it too: Shift+Tab from inside a tabbable container reaches the container.
      if ((from.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING) !== 0) {
        target = element;
        break;
      }
    }
  }
  if (!target) return false;
  target.focus();
  return true;
}
