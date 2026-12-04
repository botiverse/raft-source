import { useEffect, useMemo, useRef } from "react";
import type { RefObject } from "react";
import { DISMISS_LAYER_ATTR } from "../components/ui/dismissLayer";
import { isElementNode, useOwnerDocument, viewOf } from "../utils/ownerDocument";

// What the panel's messages open floats in document.body, outside the
// popover: the selected-text Quote / Copy bar, the reaction and emoji
// pickers, a message's or sender's context menu and their backdrops, a
// dialog opened from them. While one is open, a press or Esc is that
// layer's: it closes or acts in the layer, and the panel stays open
// (otherwise closing the panel would unmount the composer a Quote is meant
// for, and the action with it). Some carry the dismiss-layer marker only on
// their backdrop, not on their items, so the press is judged by what was open
// when it began, not by where it lands (see useLayerGesture).
const LAYER_ABOVE_PANEL = `[${DISMISS_LAYER_ATTR}]:not([${DISMISS_LAYER_ATTR}="false"]), [data-message-selection-shortcut="true"]`;

/** A layer above the panel is open now in `doc` (the panel's window): one in LAYER_ABOVE_PANEL that is neither the panel nor inside it. */
export function layerAbovePanelOpen(doc: Document, panel: HTMLElement | null): boolean {
  return Array.from(doc.querySelectorAll(LAYER_ABOVE_PANEL)).some((layer) => layer !== panel && !panel?.contains(layer) && !layer.contains(panel));
}

/**
 * While the panel is open: whether the press or key in progress began with a
 * layer above it open. Read first, in the window's capture phase, before the
 * layer handles the press or Esc and unmounts (its item is then gone, or
 * focus falls to the body). A new press or key starts over.
 */
function useLayerGesture(active: boolean, panelRef: { readonly current: HTMLElement | null }, drawnIn: Document | undefined): { readonly current: () => boolean } {
  const began = useRef(false);
  // The window the otter is drawn in: an object window's own (a Chat or Thread window), whose presses and keys never
  // reach the main window, and whose layers are in its own document.
  const own = useOwnerDocument();
  const doc = drawnIn ?? own;
  useEffect(() => {
    if (!active) {
      began.current = false;
      return undefined;
    }
    // Any key, not only Esc: Enter on a menu item closes the menu too, and focus falls to the body.
    const begin = () => { began.current = layerAbovePanelOpen(doc, panelRef.current); };
    const view = viewOf(doc);
    view.addEventListener("pointerdown", begin, true);
    // keydown-global-exempt: only notes whether a layer above the panel is open as the key begins; handles no key
    view.addEventListener("keydown", begin, true);
    return () => {
      view.removeEventListener("pointerdown", begin, true);
      view.removeEventListener("keydown", begin, true);
    };
  }, [active, panelRef, doc]);
  return useMemo(() => ({ current: () => began.current }), []);
}


/** The part of Base UI's open-change details the panel's close reads. */
interface PanelCloseDetails {
  reason: string;
  event: Event;
  cancel: () => void;
  allowPropagation: () => void;
}

/**
 * For the otter's popover (`panelRef` on its popup): `keepsOpen(details)` cancels a close by an outside
 * press, its focus-out or Esc that belongs to a layer above the panel, and
 * says so. A canceled Esc goes on to the layer's own handler (useShortcutLayer,
 * on the document): Base UI would stop it at the panel.
 *
 * `drawnIn`: the document the otter and its panel are drawn in, when that is not its owner's (a docked otter is
 * portalled into the main window's body, whichever window its composer is in).
 */
export function useLayerAbovePanel(active: boolean, drawnIn?: Document): { panelRef: RefObject<HTMLDivElement | null>; keepsOpen: (details: PanelCloseDetails) => boolean } {
  const panelRef = useRef<HTMLDivElement>(null);
  const gesture = useLayerGesture(active, panelRef, drawnIn);
  return useMemo(() => ({
    panelRef,
    keepsOpen: (details: PanelCloseDetails) => {
      if (details.reason !== "outside-press" && details.reason !== "focus-out" && details.reason !== "escape-key") return false;
      const event = details.event as Event & { relatedTarget?: EventTarget | null };
      const target = details.reason === "focus-out" ? event.relatedTarget : event.target;
      // isElementNode, not `instanceof Element`: an object window's nodes are another realm's.
      const onLayer = details.reason !== "escape-key" && isElementNode(target) && target.closest(LAYER_ABOVE_PANEL) !== null;
      if (!gesture.current() && !onLayer) return false;
      details.cancel();
      if (details.reason === "escape-key") details.allowPropagation();
      return true;
    },
  }), [gesture]);
}
