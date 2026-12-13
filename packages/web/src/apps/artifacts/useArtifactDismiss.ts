import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";

import { isModalLayerOpen, useShortcutLayer } from "../../features/shortcuts";
import { onExternalLeave } from "../../utils/externalLeave";
import { docOf, isElementNode, useOwnerDocument } from "../../utils/ownerDocument";
import { createDismissLayer } from "./artifactDismissLayer";
import type { Dismissable, DismissBy, DismissLayer } from "./artifactDismissLayer";
import { dismissPolicy, surfaceEntry } from "./artifactDismissSurfaces";
import type { DismissableInstance } from "./artifactDismissSurfaces";
import { useArtifactFind } from "./artifactFind";
import { dismissalHearsLeave, isArtifactFrame } from "./artifactPageSignals";

/** Native `KeyboardEvent` IME composition check (works for both DOM `KeyboardEvent` and Safari's `keyCode === 229`). */
function isNativeInputMethodKey(event: Event | null): boolean {
  if (!event || !("keyCode" in event)) return false;
  const key = event as KeyboardEvent;
  return key.isComposing === true || key.keyCode === 229;
}

/**
 * Optional per-pane dismissal scope (used by multi-pane workspace Artifact tabs) so Escape pressed
 * in pane A (either in Raft or inside pane A's Porthole frame) never closes a card open in pane B.
 */
export interface ArtifactDismissScope {
  id: symbol;
  /** True when a cross-origin frame host element belongs to this pane. */
  ownsHost?: (host: Element) => boolean;
}

const DismissScopeContext = createContext<ArtifactDismissScope | null>(null);
export const ArtifactDismissScopeProvider = DismissScopeContext.Provider;
export function useArtifactDismissScope(): ArtifactDismissScope | null {
  return useContext(DismissScopeContext);
}

/**
 * The dismissal layers (artifactDismissLayer: the rule and who is open) and what they hear:
 * - While anything is open in a document: a click anywhere in that document (for what is drawn in
 *   the page's flow), and external Esc from that window's Artifact page (`onExternalLeave`,
 *   subscribed per open surface so newest-first closes whichever card or popover opened last).
 * - Always, once this module is loaded: external presses (`onExternalLeave`, `leave.kind ===
 *   "press"`), routed by `leave`'s own document to that window's layer whether anything is open on
 *   it now or not — so after a blank-ground press closes the last card (including when its
 *   `onPress` arrives after a Popover's `blur` unmount), a subsequent press on that marker within
 *   `SAME_MARK_MS` still reaches `externalPress()` and clears `closedByExternalPress` before
 *   `activated` arrives.
 * No listener here is on a window: a press in the page is the page's own report, and the one blur
 * that still counts is the one a raft-ui Popover hears itself (`change`, below). One layer per
 * document: the main window's, or an object window's (#337 PR3), whose clicks and leaves never
 * reach another window's layer.
 */
const layers = new WeakMap<Document, DismissLayer>();

/** The dismissal layer of `doc`'s window, made the first time it is asked for. */
export function dismissLayerOf(doc: Document): DismissLayer {
  let layer = layers.get(doc);
  if (!layer) {
    layer = createDismissLayer();
    layers.set(doc, layer);
  }
  return layer;
}

// Persistent across closes: a layer outlives its open surfaces, so every external press in a
// window's page reaches that window's layer even when nothing is open on it now.
onExternalLeave((leave) => {
  if (leave.kind !== "press" || !dismissalHearsLeave(leave)) return false;
  // The window the page is drawn in: its frame's document, else the window the producer names.
  const targetDoc = docOf(leave.host ?? leave.view);
  if (isModalLayerOpen(targetDoc)) return false;
  layers.get(targetDoc)?.externalPress();
  return false;
});

/** The documents wired, each with how many open things are in it. */
const wiredDocuments = new Map<Document, { count: number; unwire: () => void }>();

function wireDocument(doc: Document, layer: DismissLayer): () => void {
  const pressed = (event: MouseEvent) => layer.press(event);
  // A click, not the pointer going down: closing a card moves what is under the pointer (the
  // margin's cards re-place), and the press would then end on something else and click nothing.
  doc.addEventListener("click", pressed, true);
  return () => doc.removeEventListener("click", pressed, true);
}

/**
 * Put one open surface's entry on the layer of `doc` (the document it is drawn in), wiring what
 * that layer hears while anything is open. Returns its removal. What useDismissable does as it
 * opens (and tests, without React).
 */
export function openDismissable(entry: Dismissable, doc: Document, scope: ArtifactDismissScope | null = null): () => void {
  const layer = dismissLayerOf(doc);
  const remove = layer.add(entry);
  const wired = wiredDocuments.get(doc);
  if (wired) wired.count += 1;
  else wiredDocuments.set(doc, { count: 1, unwire: wireDocument(doc, layer) });
  const offEscape = onExternalLeave((leave) => {
    if (leave.kind !== "escape" || !dismissalHearsLeave(leave)) return false;
    if (docOf(leave.host ?? leave.view) !== doc || isModalLayerOpen(doc)) return false;
    if (scope?.ownsHost && leave.host && !scope.ownsHost(leave.host)) return false;
    return layer.externalEscape(scope?.id);
  });
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    offEscape();
    remove();
    const own = wiredDocuments.get(doc);
    if (own) {
      own.count -= 1;
      if (own.count === 0) {
        own.unwire();
        wiredDocuments.delete(doc);
      }
    }
  };
}

/**
 * A marker's `activated` that only repeats the press that just closed its card (ArtifactFrame).
 * `doc`: the document the Artifact's frame is drawn in.
 */
export const sameMarkAgain = (mark: string, doc: Document) => layers.get(doc)?.sameMarkAgain(mark) ?? false;

/** Raft's own Esc, taken by nothing under the focus: closes the card on top of its window's layer (the surface's key handler). */
export const escapeTopCard = (event: Event) => layers.get(docOf(event.target))?.escape(event) ?? false;

/** Closes the card on top of `doc`'s dismissal layer belonging strictly to `scope` (a workspace tab pane). */
export const escapeTopCardInScope = (doc: Document, scope: symbol, event: Event | null = null): boolean =>
  layers.get(doc)?.escape(event, scope) ?? false;

export interface DismissableHandle {
  /** A raft-ui Popover's or Drawer's `onOpenChange`: Esc and a press outside go through the rule, its other ways out close it. */
  change: (next: boolean, details?: { reason?: string; event?: Event; cancel?: () => void }) => void;
  /** What its own handlers heard (Esc in an in-flow card), through the rule. True: it answered. */
  signal: (by: DismissBy, event?: Event | null) => boolean;
}

/**
 * One card, box or bar on the dismissal layer while `open` (artifactDismissLayer has the rule,
 * artifactDismissSurfaces each surface's policy). The component names its `surface` and keeps
 * what it alone knows: how to close (`close`, told what closed it), and where it is drawn
 * (`element`). It never listens for a press outside or reads the page itself.
 */
export function useDismissable(isOpen: boolean, options: DismissableInstance): DismissableHandle {
  const latest = useRef(options);
  const find = useArtifactFind();
  const findRef = useRef(find);
  useLayoutEffect(() => {
    latest.current = options;
    findRef.current = find;
  });
  const scope = useContext(DismissScopeContext);
  // The latest options, read only when the layer asks (a press, a key), never while rendering.
  // Pass `scope?.id` directly into `surfaceEntry` (never spread its return value) so its live getters stay live.
  const [entry] = useState(() => surfaceEntry({ get current() { return latest.current; } }, scope?.id));
  const { card, inFlow } = dismissPolicy(options.surface);
  const doc = useOwnerDocument();
  // After the effect above (in order), so the entry, and a card the layer closes as this one opens,
  // read the latest options.
  useEffect(() => {
    if (!isOpen) return;
    return openDismissable(entry, doc, scope);
  }, [entry, isOpen, doc, scope]);
  // Find bar takes Escape ahead of comment cards even when focus sits inside a portaled comment box
  // (where Base UI Popover handles Escape before the event bubbles to the surface/shell; #proj-workspace:#479 A4).
  const closeOpenFindFirst = useCallback((event: Event | null, cancel?: () => void): boolean => {
    if (latest.current.surface === "find-bar") return false;
    const activeFind = findRef.current;
    if (!activeFind?.open) return false;
    if (event?.defaultPrevented || isModalLayerOpen(doc) || isNativeInputMethodKey(event)) return false;
    cancel?.();
    event?.preventDefault();
    activeFind.close();
    return true;
  }, [doc]);
  const signal = useCallback((by: DismissBy, event: Event | null = null) => {
    if (by === "escape") {
      if (isNativeInputMethodKey(event)) return true;
      if (closeOpenFindFirst(event)) return true;
    }
    return dismissLayerOf(doc).signal(entry, by, event);
  }, [closeOpenFindFirst, entry, doc]);
  const change = useCallback((next: boolean, details?: { reason?: string; event?: Event; cancel?: () => void }) => {
    if (next) return;
    const event = details?.event ?? null;
    if (details?.reason === "escape-key") {
      if (isNativeInputMethodKey(event)) {
        details.cancel?.();
        return;
      }
      if (closeOpenFindFirst(event, details.cancel)) return;
      signal("escape", event);
    }
    else if (details?.reason === "outside-press") {
      // raft-ui closes a non-modal Popover (ArtifactCardShell) as on a press outside when its window blurs
      // with the focus gone into an <iframe> (raft-design #1405). Into an Artifact's frame, that is the layer's
      // `externalBlur`, not this card's own press outside: the page reports the same press itself (Porthole's
      // `onPress`), and the layer takes the two as one, so the card's marker pressed there leaves it closed
      // (`sameMarkAgain`). The only blur Raft still reads as a press in the page; no listener here is on a window.
      // Focus the keyboard moved into the page (Tab past the head's last button, raft-ui's `data-input-modality`) is
      // no press there: the card stays (#proj-workspace:#385: Chrome closed it, Firefox kept it). A press in the page
      // after keys is still heard: the page reports it itself (`externalPress`).
      const active = doc.activeElement;
      if (event?.type === "blur" && isElementNode(active) && active.localName === "iframe" && isArtifactFrame(active)) {
        if (!isModalLayerOpen(doc) && doc.documentElement.getAttribute("data-input-modality") !== "keyboard") dismissLayerOf(doc).externalBlur(event);
        return;
      }
      signal("press", event);
    } else entry.close("closed", event);
  }, [closeOpenFindFirst, doc, entry, signal]);
  // A card in the page's flow has no Popover to hear Esc with the focus nowhere (dropped by a press
  // on blank ground): Esc closes it then too. With the focus on something, the key is that thing's,
  // or the surface's (`escapeTopCard`).
  useShortcutLayer("commentCard", isOpen && inFlow && card, {
    onEscape: (event) => {
      // The focus in the card's own document (an object window's has its own).
      const active = doc.activeElement;
      if (active !== null && active !== doc.body) return false;
      return signal("escape", event);
    },
  });
  return { change, signal };
}
