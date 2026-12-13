import type { TabId } from "../tabId";
import { maximizedPaneOf, setWorkspacePaneMaximized, useWorkspaceTabsStore } from "./tabsStore";

/**
 * Escape in the shell (tabs-and-panes.md, Escape; tabModule.ts (8)): each tab
 * has its own stack of handlers, registered by its Content
 * (`registerEscape`). On Escape the shell asks the focused pane's front tab's
 * handlers, last registered first, and stops at the first that closes a layer;
 * then its own step: a maximized pane restores.
 */

type EscapeHandler = (event: KeyboardEvent) => boolean;

const stacks = new Map<TabId, EscapeHandler[]>();

/** Adds `handler` on top of `tabId`'s stack; the returned function removes it. */
export function registerTabEscape(tabId: TabId, handler: EscapeHandler): () => void {
  const stack = stacks.get(tabId) ?? [];
  stack.push(handler);
  stacks.set(tabId, stack);
  return () => {
    const current = stacks.get(tabId);
    if (!current) return;
    const index = current.lastIndexOf(handler);
    if (index >= 0) current.splice(index, 1);
    if (current.length === 0) stacks.delete(tabId);
  };
}

/** Asks `tabId`'s handlers, last first; true when one closed a layer. */
export function runTabEscape(tabId: TabId, event: KeyboardEvent): boolean {
  const stack = [...(stacks.get(tabId) ?? [])];
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    if (stack[index]!(event)) return true;
  }
  return false;
}

/**
 * The shell's own step after a tab's layers (tabs-and-panes.md, Escape and
 * Maximize): with nothing else to close, a maximized pane of the anchor on
 * screen restores. A frame's forwarded Escape (`forwardEscape`) runs the tab's
 * stack and then this, as a key pressed in the pane does. A drag in progress
 * took the key before (raft-ui's drag sensors stop it in the capture phase).
 */
export function runShellEscapeStep(): boolean {
  const { anchor, anchors } = useWorkspaceTabsStore.getState();
  if (!anchor || !maximizedPaneOf(anchors[anchor])) return false;
  setWorkspacePaneMaximized(anchor, null);
  return true;
}

/** An Escape the shell should hear: not taken already, not part of an IME composition. */
export function isShellEscape(event: KeyboardEvent): boolean {
  if (event.key !== "Escape" || event.defaultPrevented) return false;
  // keyCode 229: Safari reports the key that ends a composition this way, with isComposing already false.
  return !event.isComposing && event.keyCode !== 229;
}
