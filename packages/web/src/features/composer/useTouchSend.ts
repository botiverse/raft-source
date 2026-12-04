import { useCallback } from "react";
import type { RefObject, TouchEvent } from "react";

/**
 * A finger's tap on Send (tasks #136, #161, stdrc). The tap itself must not
 * move focus out of the textarea: on a phone that closes the keyboard, the
 * layout moves under the finger, and the click the browser synthesizes
 * after the touch lands somewhere else (it missed Send, then it opened the
 * thread of the message that moved there). So the touch's end is
 * prevented, which keeps focus where it is and synthesizes no click at all,
 * and Send submits right there. Mouse and keyboard keep the plain click
 * (pointerdown is still prevented, so a mouse press keeps focus too).
 * After a tap the composer keeps focus (MessageInput's keepComposerFocused),
 * so nothing on the page moves at all.
 *
 * Returns Send's onTouchEnd. It sets `touchSendRef` before it submits; the
 * submit handler reads and clears it.
 */
export function useTouchSend(touchSendRef: RefObject<boolean>) {
  return useCallback((e: TouchEvent<HTMLButtonElement>) => {
    const button = e.currentTarget;
    const touch = e.changedTouches[0];
    // focusableWhenDisabled: a blocked Send is aria-disabled, not disabled.
    // A hold that opened its tooltip (raft-ui prevents that touchend) sends nothing either.
    if (!e.cancelable || e.defaultPrevented || !touch || button.disabled || button.getAttribute("aria-disabled") === "true" || !button.form) return;
    const rect = button.getBoundingClientRect();
    const inside = touch.clientX >= rect.left && touch.clientX <= rect.right && touch.clientY >= rect.top && touch.clientY <= rect.bottom;
    if (!inside) return;
    e.preventDefault();
    touchSendRef.current = true;
    button.form.requestSubmit(button);
  }, [touchSendRef]);
}
