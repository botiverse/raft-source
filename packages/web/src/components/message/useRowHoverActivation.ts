import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FocusEvent, PointerEvent, RefObject } from "react";

export interface QuickReactionRowHandlers {
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onBlur: (event: FocusEvent<HTMLElement>) => void;
}

/**
 * Brief hover dwell before wrapping row children in Base UI Tooltip /
 * PreviewCard portals. Prevents:
 * 1. Click swallowing ("点空") when pointerenter + pointerdown arrive within
 *    the same frame (pointerDownCapture cancels the timer before any child
 *    button can be remounted).
 * 2. Wasted portal mounts while rapidly sweeping the cursor across many rows
 *    (pointerLeave cancels the timer cleanly).
 */
export const ROW_HOVER_PORTAL_DWELL_MS = 48;

const HOVER_TRIGGER_SELECTOR = '[data-base-ui-tooltip-trigger]:hover, [data-slot="preview-card-trigger"]:hover';

/**
 * Coordinates lazy mounting of per-row hover chrome in MessageItem:
 * - `toolbarMounted`: activates immediately on mouse/pen hover, keyboard focus
 *   inside the row, or any open row popup (context menu / reaction picker).
 *   MessageHoverToolbar mounts as a sibling so it never remounts row buttons.
 * - `hoverPortalsMounted`: activates only after a short mouse/pen hover dwell
 *   with no pointer button pressed (never on touch tap, keyboard focus, text
 *   drag, or mid-click), so wrapping interactive children (avatar, sender name,
 *   reaction chips) in Tooltip / PreviewCard never drops focus or a click.
 */
export function useRowHoverActivation({
  actionable,
  popupOpen,
  messageRef,
  quickReactionHandlers,
}: {
  actionable: boolean;
  popupOpen: boolean;
  messageRef: RefObject<HTMLDivElement | null>;
  quickReactionHandlers: QuickReactionRowHandlers;
}) {
  const [toolbarActivated, setToolbarActivated] = useState(false);
  const [hoverPortalsMounted, setHoverPortalsMounted] = useState(false);
  const focusToolbarOnMountRef = useRef(false);
  const lastTouchAtRef = useRef(0);
  const pointerInsideRef = useRef(false);
  const pointerDownRef = useRef(false);
  const lastPointerTypeRef = useRef("mouse");
  const portalTimerRef = useRef<number | null>(null);
  const releaseCleanupRef = useRef<(() => void) | null>(null);

  const toolbarMounted = toolbarActivated || popupOpen;

  const clearPortalTimer = useCallback(() => {
    if (portalTimerRef.current !== null) {
      window.clearTimeout(portalTimerRef.current);
      portalTimerRef.current = null;
    }
  }, []);

  const scheduleHoverPortals = useCallback(() => {
    if (hoverPortalsMounted || pointerDownRef.current || portalTimerRef.current !== null) return;
    portalTimerRef.current = window.setTimeout(() => {
      portalTimerRef.current = null;
      if (pointerInsideRef.current && !pointerDownRef.current) {
        setHoverPortalsMounted(true);
      }
    }, ROW_HOVER_PORTAL_DWELL_MS);
  }, [hoverPortalsMounted]);

  const activateHover = useCallback((buttons = 0) => {
    pointerInsideRef.current = true;
    if (buttons !== 0) return;
    if (actionable) setToolbarActivated(true);
    scheduleHoverPortals();
  }, [actionable, scheduleHoverPortals]);

  const activateHoverFromMouse = useCallback(() => {
    if (Date.now() - lastTouchAtRef.current < 500) return;
    activateHover(0);
  }, [activateHover]);

  const activateToolbarFromProxy = useCallback(() => {
    focusToolbarOnMountRef.current = true;
    setToolbarActivated(true);
  }, []);

  // Clean up any pending dwell timer or window pointerup listener on unmount.
  useEffect(() => () => {
    clearPortalTimer();
    releaseCleanupRef.current?.();
    releaseCleanupRef.current = null;
  }, [clearPortalTimer]);

  // Synchronize keyboard focus from the 1-node proxy onto the first enabled
  // toolbar button before paint.
  useLayoutEffect(() => {
    if (!toolbarMounted || !focusToolbarOnMountRef.current) return;
    focusToolbarOnMountRef.current = false;
    const firstButton = messageRef.current?.querySelector<HTMLButtonElement>('[data-message-affordance="toolbar"] button:not(:disabled)');
    firstButton?.focus();
  }, [messageRef, toolbarMounted]);

  // When hover portals finish mounting under a stationary cursor, child Base UI
  // effects have already attached their native `mouseenter` listeners; replay
  // hover entry on any trigger currently matching `:hover` so tooltips and
  // avatar preview cards open without requiring extra mouse movement.
  useEffect(() => {
    if (!hoverPortalsMounted || !pointerInsideRef.current || pointerDownRef.current) return;
    const row = messageRef.current;
    if (!row) return;
    let hoveredTriggers: NodeListOf<HTMLElement>;
    try {
      hoveredTriggers = row.querySelectorAll<HTMLElement>(HOVER_TRIGGER_SELECTOR);
    } catch {
      return;
    }
    const pointerType = lastPointerTypeRef.current;
    for (const trigger of hoveredTriggers) {
      if (typeof PointerEvent === "function") {
        trigger.dispatchEvent(new PointerEvent("pointerover", { pointerType, bubbles: true }));
      }
      trigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    }
  }, [hoverPortalsMounted, messageRef]);

  const rowHoverHandlers = useMemo(() => ({
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === "touch") {
        lastTouchAtRef.current = Date.now();
        return;
      }
      lastPointerTypeRef.current = event.pointerType || "mouse";
      if (actionable) quickReactionHandlers.onPointerEnter();
      activateHover(event.buttons);
    },
    onPointerLeave: () => {
      pointerInsideRef.current = false;
      clearPortalTimer();
      if (actionable) quickReactionHandlers.onPointerLeave();
    },
    onPointerDownCapture: (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === "touch") {
        lastTouchAtRef.current = Date.now();
      }
      pointerDownRef.current = true;
      clearPortalTimer();
      releaseCleanupRef.current?.();
      const pointerType = event.pointerType;
      const onRelease = () => {
        pointerDownRef.current = false;
        releaseCleanupRef.current?.();
        releaseCleanupRef.current = null;
        if (pointerInsideRef.current && pointerType !== "touch") {
          scheduleHoverPortals();
        }
      };
      window.addEventListener("pointerup", onRelease, { once: true });
      window.addEventListener("pointercancel", onRelease, { once: true });
      releaseCleanupRef.current = () => {
        window.removeEventListener("pointerup", onRelease);
        window.removeEventListener("pointercancel", onRelease);
      };
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      if (actionable) {
        quickReactionHandlers.onFocus(event);
        setToolbarActivated(true);
      }
    },
    onBlur: actionable ? quickReactionHandlers.onBlur : undefined,
  }), [actionable, activateHover, clearPortalTimer, quickReactionHandlers, scheduleHoverPortals]);

  return {
    toolbarMounted,
    hoverPortalsMounted,
    activateHover,
    activateHoverFromMouse,
    activateToolbarFromProxy,
    rowHoverHandlers,
  };
}
