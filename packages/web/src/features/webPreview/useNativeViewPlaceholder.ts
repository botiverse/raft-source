import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { DesktopWebPreviewBounds, DesktopWebPreviewHideOptions } from "@botiverse/raft-shared";

import { closeToastsIn } from "../../components/toastBridge";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { emitExternalLeave } from "../../utils/externalLeave";
import { docOf, viewOf } from "../../utils/ownerDocument";
import { openNativeViewHole } from "./nativeViewHole";
import type { NativeViewHole } from "./nativeViewHole";
import { OVERLAY_PORTAL_SELECTOR, onlyToastsCover, overlayCovers } from "./webPreviewOverlayDom";
import { useOverlayCovers } from "./webPreviewOverlays";

/** What a placeholder needs of the shell: the single view's bridge, or the tabs' (both have these). */
export interface NativeViewPlacement {
  setBounds(bounds: DesktopWebPreviewBounds): void;
  setVisible(visible: boolean, options?: DesktopWebPreviewHideOptions): Promise<string | null>;
  /** Absent on older shells: hiding there snapshots and hides at once. */
  capture?(): Promise<string | null>;
  /** The shell raises the page above the view instead of hiding it (DesktopWebPreviewBridge.raisesPage). */
  raisesPage?: true;
}

function isStill(image: unknown): image is string {
  return typeof image === "string" && image.startsWith("data:image/");
}

/** Resolves once the image is decoded (or failed to), so an <img> of it paints on its first frame. */
function decoded(image: string): Promise<void> {
  if (typeof Image === "undefined") return Promise.resolve();
  const element = new Image();
  element.src = image;
  return typeof element.decode === "function" ? element.decode().catch(() => {}) : Promise.resolve();
}

/** Resolves after the next frame has been painted (the one a render committed just now shows in). */
function painted(): Promise<void> {
  if (typeof requestAnimationFrame === "undefined") return Promise.resolve();
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

/**
 * The placeholder a native view of the shell is laid over: reports its box
 * (CSS px, relative to the window; the shell applies the page zoom) whenever
 * it resizes, the window resizes or anything scrolls, and keeps the overlay rule: the native view
 * draws above every DOM layer, so while a raft-ui overlay overlaps the
 * placeholder (webPreviewOverlays.ts) the view hides and the placeholder
 * shows the still the shell took of it. On shells that can capture without
 * hiding, the view hides only once that still is painted, so the placeholder
 * is never blank in between (#proj-deskop:#15). Where the shell raises the
 * page instead (`raisesPage`: Canary's page-view main window,
 * #proj-desktop:#16) nothing hides and no still is taken: the page cuts a
 * hole in its own layers over the placeholder (nativeViewHole.ts), then the
 * shell puts it above the view, so the overlay draws over the live page;
 * when the overlay goes the shell lowers the page first, then the hole
 * closes. Returns whether it is covered and that still. `stillKey` names the
 * page the still is of (the tab): a still of another one is never shown.
 * `native`: whether a view lies under the placeholder now (an empty tab has
 * none and shows its own content there: no hole is cut over it). `active` false: the placeholder is mounted but not
 * on screen (a page tab hidden under workspace tabs): it reports nothing (no box, no visibility, no press), so the
 * view shown elsewhere is never moved to it.
 */
export function useNativeViewPlaceholder(
  placeholderRef: RefObject<HTMLElement | null>,
  view: NativeViewPlacement,
  stillKey = "",
  native = true,
  active = true,
): { covered: boolean; snapshot: string | null } {
  const [still, setStill] = useState<{ key: string; image: string } | null>(null);
  // The still is taken when the overlay comes, of the page showing then: the key only labels it.
  const stillKeyRef = useRef(stillKey);
  stillKeyRef.current = stillKey;
  const elementRef = useRef<HTMLElement | null>(null);
  // The raise path (`raisesPage`): the hole while one is cut, and whether the shell was last asked to raise.
  const holeRef = useRef<NativeViewHole | null>(null);
  const raisedRef = useRef(false);
  const raiseRequestRef = useRef(0);

  // The placeholder's box → the view's bounds. A resize (the placeholder's
  // own or the window's) reports at once: the layout is fresh then, and
  // waiting a frame left the native view a frame or two behind the
  // placeholder while the window was dragged (#proj-deskop:#14). Scrolls,
  // which can come many times a frame, still report once a frame.
  useEffect(() => {
    const element = placeholderRef.current;
    elementRef.current = element;
    if (!element || !active) return;
    let frame = 0;
    const send = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      const rect = element.getBoundingClientRect();
      view.setBounds({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
      holeRef.current?.update();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(send);
    };
    send();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(send);
    resize?.observe(element);
    window.addEventListener("resize", send);
    // Capture: a scroll in any ancestor moves the placeholder.
    window.addEventListener("scroll", schedule, true);
    return () => {
      resize?.disconnect();
      window.removeEventListener("resize", send);
      window.removeEventListener("scroll", schedule, true);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [active, placeholderRef, view]);

  // The overlay rule: hidden (with its still shown here) while an overlay overlaps.
  const covered = useOverlayCovers(placeholderRef);
  // Tracks the last reported visibility state: `"init"` means nothing has been shown yet, so an initial DOM overlap
  // (detected synchronously in effect via overlayCovers before useOverlayCovers catches up) hides without capturing.
  const visibilityStateRef = useRef<"init" | "shown" | "hidden">("init");
  useEffect(() => {
    if (!active) return;
    const coveredNow = covered || (elementRef.current !== null && overlayCovers(elementRef.current));
    let current = true;
    if (view.raisesPage === true) {
      const request = ++raiseRequestRef.current;
      const closeHole = () => {
        holeRef.current?.close();
        holeRef.current = null;
      };
      if (coveredNow) {
        visibilityStateRef.current = "hidden";
        // The hole first, while the view still lies above it (nothing of it shows), painted, then the page goes up.
        const element = elementRef.current;
        if (native && element && !holeRef.current) holeRef.current = openNativeViewHole(element);
        if (!native) closeHole();
        raisedRef.current = true;
        void painted().then(() => {
          if (raiseRequestRef.current === request) return view.setVisible(false, { raise: true });
        }).catch(() => {});
      } else {
        visibilityStateRef.current = "shown";
        raisedRef.current = false;
        // The page down first (the view above it again), then the hole closes: neither shows.
        const after = () => {
          if (raiseRequestRef.current === request) closeHole();
        };
        void view.setVisible(true).then(after, after);
      }
      // No still on this path: nothing is ever set to show.
      return;
    }
    if (coveredNow && visibilityStateRef.current === "init") {
      visibilityStateRef.current = "hidden";
      void view.setVisible(false, { snapshot: false }).then(() => {
        if (current) setStill(null);
      }, () => {});
    } else if (coveredNow && visibilityStateRef.current === "hidden") {
      // Already hid on covered mount before useOverlayCovers updated `covered`; avoid a duplicate hide or capture.
    } else if (coveredNow && view.capture) {
      visibilityStateRef.current = "hidden";
      // Still first, view after: capture (the view keeps showing), paint the still here, then hide.
      const key = stillKeyRef.current;
      void view.capture().catch(() => null).then(async (image) => {
        if (!current) return;
        if (isStill(image)) {
          await decoded(image);
          if (!current) return;
          setStill({ key, image });
          await painted();
          if (!current) return;
        } else {
          setStill(null);
        }
        // Hidden even without a still (the capture failed): the overlay must not stay under the view.
        await view.setVisible(false, { snapshot: false });
      }).catch(() => {});
    } else if (coveredNow) {
      visibilityStateRef.current = "hidden";
      void view.setVisible(false).then((image) => {
        if (current) setStill(isStill(image) ? { key: stillKeyRef.current, image } : null);
      }, () => {});
    } else {
      visibilityStateRef.current = "shown";
      void view.setVisible(true).then(() => {
        if (current) setStill(null);
      }, () => {});
    }
    return () => {
      current = false;
    };
  }, [active, view, covered, native]);

  // No longer active (a page tab hidden): as unmounted below, and it starts over as new when it is active again, so
  // an overlay still over it then hides the view at once instead of being taken as already hidden.
  useEffect(() => {
    if (active) return;
    visibilityStateRef.current = "init";
    raiseRequestRef.current += 1;
    holeRef.current?.close();
    holeRef.current = null;
    if (raisedRef.current) void view.setVisible(false, { snapshot: false }).catch(() => {});
    raisedRef.current = false;
  }, [active, view]);

  // Unmounted (or another view) while raised: the hole goes with the placeholder, and the view hides as it would
  // have under a still, which lowers the page too (nothing is left for it to be above).
  useEffect(() => () => {
    if (!view.raisesPage) return;
    raiseRequestRef.current += 1;
    holeRef.current?.close();
    holeRef.current = null;
    if (raisedRef.current) void view.setVisible(false, { snapshot: false }).catch(() => {});
    raisedRef.current = false;
    visibilityStateRef.current = "init";
  }, [view]);

  // Covered by toasts only (no menu, dialog or drag): a press in the page's place closes them, so the page is back
  // at once instead of a still (or, raised, a page whose presses all go to Raft) for the toasts' whole life: the
  // "signed in without asking" toast over a rail App just signed in kept it unclickable for seconds
  // (#proj-workspace:#496). The press itself lands nowhere (it reaches the Raft page, not the browser page).
  useEffect(() => {
    if (!covered || !active) return;
    const element = elementRef.current;
    if (!element) return;
    const doc = docOf(element);
    const onPress = (event: PointerEvent) => {
      if (!element.isConnected) return;
      const rect = element.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom) return;
      // On a toast itself: the toast's own (its close button, a swipe, its action).
      const target = event.target as Element | null;
      if (typeof target?.closest === "function" && target.closest(OVERLAY_PORTAL_SELECTOR)) return;
      if (onlyToastsCover(element, doc)) closeToastsIn(doc);
    };
    doc.addEventListener("pointerdown", onPress, true);
    return () => doc.removeEventListener("pointerdown", onPress, true);
  }, [active, covered]);

  // A press inside the shell's native browser view never reaches this document: emit an external
  // leave (`area: "native-browser"`, `kind: "press"`, as the shell reports it) while this
  // placeholder is uncovered and connected (#proj-workspace:#385).
  useEffect(() => {
    if (covered || !active) return;
    const onLeave = getDesktopBridge()?.webPreview?.onLeave;
    if (!onLeave) return;
    return onLeave((kind) => {
      const element = elementRef.current;
      if (!element || !element.isConnected) return;
      const doc = docOf(element);
      emitExternalLeave({ area: "native-browser", kind, host: element, view: viewOf(doc) });
    });
  }, [active, covered]);

  return { covered, snapshot: covered && still && still.key === stillKey ? still.image : null };
}
