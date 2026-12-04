import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, RefCallback } from "react";

const DEFERRED_TOOLTIP_DELAY_MS = 600;
const TOUCH_LONG_PRESS_DELAY_MS = 500;
const POINTER_FOCUS_GUARD_MS = 600;

export interface DeferredTooltipIdleProps {
  onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerLeave: () => void;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onFocus: () => void;
  onBlur: () => void;
}

/**
 * High-density list hook over AppTooltip: keeps only the trigger element
 * mounted until the pointer lingers for the standard tooltip delay (600ms),
 * a touch long-press reaches 500ms, or the element receives keyboard focus,
 * avoiding mounting dozens of idle Base UI Tooltip roots during initial render.
 *
 * Clears `defaultOpen` once closed (`onOpenChange`) so a later branch remount
 * never spontaneously reopens an old tooltip.
 */
export function useDeferredTooltip(): {
  engaged: boolean;
  defaultOpen: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefCallback<HTMLElement>;
  idleProps: DeferredTooltipIdleProps;
} {
  const [state, setState] = useState<{ engaged: boolean; defaultOpen: boolean }>({
    engaged: false,
    defaultOpen: false,
  });
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerDownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerDownRef = useRef(false);
  const restoreFocusRef = useRef(false);
  const triggerElRef = useRef<HTMLElement | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    clearTimer();
    if (pointerDownTimerRef.current !== null) {
      clearTimeout(pointerDownTimerRef.current);
      pointerDownTimerRef.current = null;
    }
  }, [clearTimer]);

  const triggerRef = useCallback((node: HTMLElement | null) => {
    triggerElRef.current = node;
  }, []);

  useLayoutEffect(() => {
    if (!state.engaged || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const node = triggerElRef.current;
    if (node && document.activeElement !== node) {
      node.focus({ preventScroll: true });
    }
  }, [state.engaged]);

  const armPointerGuard = useCallback((durationMs: number) => {
    pointerDownRef.current = true;
    if (pointerDownTimerRef.current !== null) clearTimeout(pointerDownTimerRef.current);
    pointerDownTimerRef.current = setTimeout(() => {
      pointerDownTimerRef.current = null;
      pointerDownRef.current = false;
    }, durationMs);
  }, []);

  const handlePointerEnter = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") return;
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      restoreFocusRef.current = false;
      setState({ engaged: true, defaultOpen: true });
    }, DEFERRED_TOOLTIP_DELAY_MS);
  }, [clearTimer]);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    clearTimer();
    // Hold the pointer guard past tap/click release so compatibility focus on
    // touch finger-up never replaces the button before `click` fires.
    armPointerGuard(POINTER_FOCUS_GUARD_MS);
    if (event.pointerType === "touch") {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        restoreFocusRef.current = false;
        setState({ engaged: true, defaultOpen: true });
      }, TOUCH_LONG_PRESS_DELAY_MS);
    }
  }, [armPointerGuard, clearTimer]);

  const handlePointerUp = useCallback(() => {
    clearTimer();
    // Keep the guard briefly through the immediate compatibility focus/click tick.
    armPointerGuard(80);
  }, [armPointerGuard, clearTimer]);

  const handleFocus = useCallback(() => {
    if (pointerDownRef.current) return;
    clearTimer();
    restoreFocusRef.current = true;
    setState({ engaged: true, defaultOpen: true });
  }, [clearTimer]);

  const onOpenChange = useCallback((open: boolean) => {
    if (!open) {
      setState((current) => (current.defaultOpen ? { ...current, defaultOpen: false } : current));
    }
  }, []);

  const idleProps = useMemo<DeferredTooltipIdleProps>(() => ({
    onPointerEnter: handlePointerEnter,
    onPointerLeave: clearTimer,
    onPointerDown: handlePointerDown,
    onPointerUp: handlePointerUp,
    onPointerCancel: handlePointerUp,
    onFocus: handleFocus,
    onBlur: clearTimer,
  }), [clearTimer, handleFocus, handlePointerDown, handlePointerEnter, handlePointerUp]);

  return {
    engaged: state.engaged,
    defaultOpen: state.defaultOpen,
    onOpenChange,
    triggerRef,
    idleProps,
  };
}
