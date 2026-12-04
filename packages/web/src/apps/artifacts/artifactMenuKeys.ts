import type { KeyboardEvent, MouseEvent } from "react";

/**
 * The keyboard's context menu (Shift+F10, the ContextMenu key) on a focused Artifact (a home page tile or row, a
 * message's card) opens its menu at it, not at the window's corner, where a keyboard's own `contextmenu` event says it
 * is. Shared by the home page's menu (ArtifactHomeMenu) and the message card's (ArtifactCardMenu).
 */
function openAt(element: HTMLElement) {
  const box = element.getBoundingClientRect();
  element.dispatchEvent(new globalThis.MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX: box.left + Math.min(24, box.width / 2),
    clientY: box.top + Math.min(24, box.height / 2),
  }));
}

/** Shift+F10 or the ContextMenu key on the menu's trigger: its menu, at it. */
export function artifactMenuKey(event: KeyboardEvent<HTMLElement>) {
  if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
    event.preventDefault();
    openAt(event.currentTarget);
  }
}

/** A browser's own `contextmenu` from the keyboard (no pointer, at 0,0): opened at the trigger instead. */
export function artifactMenuFromKeyboard(event: MouseEvent<HTMLElement>) {
  const native = event.nativeEvent as globalThis.PointerEvent;
  if (native.isTrusted && (native.pointerType === "" || (native.clientX === 0 && native.clientY === 0))) {
    event.preventDefault();
    event.stopPropagation();
    openAt(event.currentTarget);
  }
}
