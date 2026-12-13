import { useCallback, useEffect, useRef } from "react";
import type { RefObject } from "react";

/**
 * Check again goes away under focus when the server answers: focus moves to the status (which then reads the new
 * status), not the page.
 */
export function useRecheckFocusHandoff<T extends HTMLElement>(showsRecheck: boolean, target?: RefObject<HTMLElement | null>) {
  const statusRef = useRef<T>(null);
  const recheckFocusedRef = useRef(false);
  // After the commit (not its layout phase): the target may be a later sibling's, whose ref is set only then.
  useEffect(() => {
    if (showsRecheck || !recheckFocusedRef.current) return;
    recheckFocusedRef.current = false;
    if (document.activeElement === null || document.activeElement === document.body) (target ?? statusRef).current?.focus();
  }, [showsRecheck, target]);
  const noteRecheckFocused = useCallback(() => { recheckFocusedRef.current = true; }, []);
  // Some browsers blur an element as it is removed: forget the focus only
  // after the hand-off above has had its look.
  const noteRecheckBlurred = useCallback(() => {
    setTimeout(() => { recheckFocusedRef.current = false; }, 0);
  }, []);
  return { statusRef, noteRecheckFocused, noteRecheckBlurred };
}
