import { useEffect, useState } from "react";
import type { CSSProperties } from "react";

/**
 * A phone's narrow presentation surface (NarrowDialog): a bottom sheet over the
 * scrim, as tall as its content up to 90% of the screen (a longer body scrolls
 * inside it), its top corners on the dialog radius like raft-ui's bottom-sheet
 * Drawer (`rounded-t-dialog`, popover layer, seam ring, float shadow); it
 * slides up (reduced motion: no slide). When its content changes height it
 * animates to the new one (useNarrowSheetHeightMotion). With the keyboard up it
 * sits on the keyboard and is at most the space above it
 * (useNarrowKeyboardBox), so its head stays in view (raft-design dialog.md,
 * "The sheet"; artin, 2026-11-27). A raft-ui DialogContent passes it as its
 * className (tailwind-merge drops the centred card's position, width, height,
 * radius and ring); the phone sheets (NarrowDialogContent,
 * FramedDialogContent) use it as is.
 *
 * `--narrow-sheet-height` is set only while the height animates, so a height
 * in px can transition; at rest it is unset and the height is the content's.
 */
export function narrowSurfaceClass() {
  return [
    "fixed inset-x-0 top-auto bottom-0 left-0 h-(--narrow-sheet-height,auto) max-h-[90dvh] w-full max-w-none translate-none",
    "transition-[height] duration-200 ease-slide motion-reduce:transition-none",
    "overflow-clip rounded-none rounded-t-dialog bg-layer-popover shadow-float ring-1 ring-line-seam",
    "narrow-dialog-enter",
    "flex flex-col text-foreground outline-none",
    "pr-[env(safe-area-inset-right,0px)] pl-[env(safe-area-inset-left,0px)]",
    // A raft-ui DialogBody inside: the phone's 16px margin, room under the
    // head's seam, the home indicator's inset at the bottom, and (a grid body
    // taller than its content) rows packed at the top, not stretched.
    "[&_[data-slot=dialog-body]]:px-4 [&_[data-slot=dialog-body]]:pt-4 [&_[data-slot=dialog-body]]:pb-[max(16px,env(safe-area-inset-bottom,0px))] [&_[data-slot=dialog-body]]:content-start",
    // A step that brings its own framed surface (onboarding's setup steps,
    // with their own head and footer) is the sheet's width, unframed, as tall
    // as its content; once the sheet reaches 90% it shrinks and its body scrolls.
    "[&>[data-slot=dialog-surface]]:min-h-0 [&>[data-slot=dialog-surface]]:max-h-none [&>[data-slot=dialog-surface]]:w-full [&>[data-slot=dialog-surface]]:max-w-none [&>[data-slot=dialog-surface]]:flex-1",
    "[&>[data-slot=dialog-surface]]:rounded-none [&>[data-slot=dialog-surface]]:shadow-none [&>[data-slot=dialog-surface]]:ring-0",
  ].join(" ");
}

/**
 * The sheet's box while the on-screen keyboard is up: docked to the top of the
 * keyboard (the visual viewport's bottom), and no taller than the visual
 * viewport, nor than its usual 90% of the window. It is still as tall as its
 * content within that, so a short form stays short: the head stays in view and
 * a longer body scrolls above the keyboard. `undefined` otherwise (the CSS box).
 */
export function useNarrowKeyboardBox(active: boolean): CSSProperties | undefined {
  const [box, setBox] = useState<CSSProperties | undefined>(undefined);
  useEffect(() => {
    const viewport = typeof window === "undefined" ? undefined : window.visualViewport;
    if (!active || !viewport) return;
    const update = () => {
      const focused = document.activeElement;
      const editing = focused instanceof HTMLInputElement
        || focused instanceof HTMLTextAreaElement
        || (focused instanceof HTMLElement && focused.isContentEditable);
      const keyboardUp = editing && window.innerHeight - viewport.height > 100;
      const room = Math.round(Math.min(viewport.height, window.innerHeight * 0.9));
      const bottom = Math.round(Math.max(window.innerHeight - Math.max(viewport.offsetTop, 0) - viewport.height, 0));
      setBox((previous) => {
        if (!keyboardUp) return previous === undefined ? previous : undefined;
        return previous?.bottom === `${bottom}px` && previous?.maxHeight === `${room}px`
          ? previous
          : { top: "auto", bottom: `${bottom}px`, maxHeight: `${room}px` };
      });
    };
    // The keyboard opening resizes the visual viewport, so listening is enough.
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update, { passive: true });
    document.addEventListener("focusin", update);
    document.addEventListener("focusout", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      document.removeEventListener("focusin", update);
      document.removeEventListener("focusout", update);
    };
  }, [active]);
  return active ? box : undefined;
}

/** How long the sheet takes to reach a new height (raft-design dialog.md, "The sheet"). */
const SHEET_HEIGHT_MS = 200;

/**
 * The sheet is as tall as its content, so content that changes height (the
 * next step of a flow, a text box growing as people type) would make it jump.
 * Instead it goes from the old height to the new one over 200ms on ease-slide:
 * the height is pinned at the old one in px for a moment, then set to the new
 * one in px, which CSS transitions (`height: auto` can't), and unpinned when
 * it gets there. With reduced motion it changes at once. A new width or cap
 * (the window resized, the keyboard up or down) changes it at once too: only
 * content animates it. A change that comes during the move is picked up when
 * it ends. Mirrors raft-ui's DialogSheetContent (useSheetHeightMotion).
 */
export function useNarrowSheetHeightMotion(popup: HTMLElement | null) {
  useEffect(() => {
    const view = popup?.ownerDocument.defaultView;
    if (!popup || !view || typeof view.ResizeObserver === "undefined") return;
    const reduced = view.matchMedia?.("(prefers-reduced-motion: reduce)");
    let rest: { height: number; width: number; cap: string } | null = null;
    let moving: ReturnType<typeof setTimeout> | undefined;

    const measure = () => {
      const box = popup.getBoundingClientRect();
      return { height: box.height, width: box.width, cap: view.getComputedStyle(popup).maxHeight };
    };
    const observer = new view.ResizeObserver(() => {
      if (moving !== undefined) return;
      const next = measure();
      const from = rest;
      rest = next;
      if (
        !from
        || reduced?.matches
        || popup.hasAttribute("data-ending-style")
        || from.width !== next.width
        || from.cap !== next.cap
        || Math.abs(from.height - next.height) < 1
      ) {
        return;
      }
      // Not watched while it moves: resizing the box it is watching inside its
      // own callback would raise the browser's "ResizeObserver loop" error.
      observer.unobserve(popup);
      popup.style.setProperty("--narrow-sheet-height", `${from.height}px`);
      // Read layout, so the old height is where the transition starts.
      popup.getBoundingClientRect();
      popup.style.setProperty("--narrow-sheet-height", `${next.height}px`);
      moving = setTimeout(() => {
        moving = undefined;
        popup.style.removeProperty("--narrow-sheet-height");
        // Unpinned it is as tall as its content now: watched again, the
        // observer reports that height at once, and if the content changed
        // during the move, it moves again from here.
        rest = { ...measure(), height: next.height };
        observer.observe(popup);
        // A frame past the transition's end, so it is unpinned where it stopped.
      }, SHEET_HEIGHT_MS + 50);
    });
    observer.observe(popup);
    return () => {
      observer.disconnect();
      clearTimeout(moving);
      popup.style.removeProperty("--narrow-sheet-height");
    };
  }, [popup]);
}
