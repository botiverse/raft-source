import type { MouseEvent as ReactMouseEvent } from "react";

// Focus the context menu's first item when it mounts, so keyboard users land
// inside the menu they just opened.
export function focusFirstMenuItem(node: HTMLDivElement | null) {
  node?.querySelector<HTMLElement>("[role='menuitem']")?.focus();
}

// Keep presses inside the context menu from reaching the dismiss backdrop.
export function stopMouseDownPropagation(event: ReactMouseEvent) {
  event.stopPropagation();
}
