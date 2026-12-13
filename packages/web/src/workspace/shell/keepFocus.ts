import { asTabId } from "../tabId";
import type { TabId } from "../tabId";
import { useSqueezeStore } from "./squeeze";
import { tabElementId } from "./tabElements";
import { closeWorkspaceTab, placeOf, useWorkspaceTabsStore } from "./tabsStore";

/**
 * Maximizing, restoring and moving lay the panes out anew (PaneGrid mounts its cells again; a tab's elements move to
 * another pane), which takes the keyboard focus with the element that had it. After `change`, once the new layout is
 * on screen: the element that had the focus gets it back where it is still in the document; else `tabId`'s tab (the
 * one moved, or the front tab of `paneId`). Nothing is moved where the focus has landed somewhere already.
 *
 * `content` (Move, Split and Maximize from a tab's menu or the bar's button; #proj-workspace:#493 A11): where the
 * focus was in that tab's content (its reply box) before it went to the tab bar or a menu on the way, it goes back
 * there, not to the tab.
 */
export function keepFocusThrough(change: () => void, target: { tabId?: TabId | null; paneId?: string | null; content?: boolean }): void {
  const before = typeof document === "undefined" ? null : document.activeElement;
  // The focus was in the tab's content, or only passed through the strip or a menu since: kept for after the change.
  const content = target.content && (!before || before === document.body || inStripOrMenu(before)) ? lastInContent : null;
  change();
  if (typeof requestAnimationFrame === "undefined") return;
  requestAnimationFrame(() => {
    const now = document.activeElement;
    if (now && now !== document.body && now !== before) return;
    if (content && onScreen(content) && tabOfElement(content) === (target.tabId ?? frontOf(target.paneId ?? null))) {
      content.focus({ preventScroll: true });
      return;
    }
    if (before instanceof HTMLElement && before !== document.body && before.isConnected) {
      before.focus({ preventScroll: true });
      return;
    }
    focusTab(target.tabId ?? frontOf(target.paneId ?? null));
  });
}

/**
 * Closes `tabId` from its pane's tab strip: its ×, Delete or Backspace on it, its menu's Close (#proj-workspace:#493
 * A7/A9). The closed tab takes the focus with it (to the body), so once the bar is laid out again the tab in front of
 * its pane, as on screen (the right neighbour where the closed one was in front), gets it, unless the focus has landed
 * somewhere else already. The pane gone with its last tab: nothing is moved.
 */
export function closeTabFromStrip(tabId: TabId): void {
  const paneId = placeOf(useWorkspaceTabsStore.getState(), tabId)?.pane.id ?? null;
  // A merged pane closed with its last tab: the bar it was closed from is its host's.
  const host = paneId ? useSqueezeStore.getState().hostOf[paneId] ?? null : null;
  closeWorkspaceTab(tabId);
  if (!paneId || typeof document === "undefined" || typeof requestAnimationFrame === "undefined") return;
  requestAnimationFrame(() => {
    const now = document.activeElement;
    if (now && now !== document.body && now.isConnected) return;
    focusTab(shownFrontOfPaneId(paneId) ?? (host ? shownFrontOfPaneId(host) : null));
  });
}

/** Focuses `tabId`'s tab in its bar (its `role="tab"` element). */
export function focusTab(tabId: TabId | null | undefined): void {
  if (!tabId || typeof document === "undefined") return;
  document.getElementById(tabElementId(tabId))?.focus({ preventScroll: true });
}

/** The tab in front of `paneId` as on screen: in the pane it is merged into, if it is (squeeze.ts). */
function shownFrontOfPaneId(paneId: string): TabId | null {
  const squeeze = useSqueezeStore.getState();
  const onScreenId = squeeze.hostOf[paneId] ?? paneId;
  return squeeze.shown[onScreenId] ?? frontOf(onScreenId);
}

function frontOf(paneId: string | null): TabId | null {
  if (!paneId) return null;
  for (const entry of Object.values(useWorkspaceTabsStore.getState().anchors)) {
    const pane = entry.panes.find((each) => each.id === paneId);
    if (pane) return pane.front;
  }
  return null;
}

/** The element the focus last went to inside a pane; a press anywhere forgets it (its focus, if any, follows). */
let lastInPane: HTMLElement | null = null;

/**
 * The element the focus last went to in a tab's content (its body or tool row), for `keepFocusThrough`'s `content`:
 * kept while the focus is in a tab bar or a menu (on the way to Move, Split or Maximize), forgotten once the focus
 * goes anywhere else or a press lands anywhere else (a click on the page's blank part leaves the focus on the body).
 */
let lastInContent: HTMLElement | null = null;

const CONTENT_SELECTOR = "[data-workspace-tab-body], [data-workspace-tab-tool-row]";

/** In a pane's tab bar or in a menu (a tab's menu is portaled out of the pane). */
function inStripOrMenu(element: Element): boolean {
  return element.closest("[data-slot=tab-bar], [role=menu]") !== null;
}

/**
 * Follows where the focus goes in the panes, for `keepFocusThroughMerge`: a focus inside a pane is remembered, a
 * press or a focus anywhere else forgets it. Returns the cleanup.
 */
export function trackPaneFocus(doc: Document = document): () => void {
  const onFocusIn = (event: FocusEvent) => {
    const target = event.target;
    lastInPane = target instanceof HTMLElement && target.closest("[data-workspace-pane]") ? target : null;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest(CONTENT_SELECTOR)) lastInContent = target;
    else if (!inStripOrMenu(target)) lastInContent = null;
  };
  const onPointerDown = (event: PointerEvent) => {
    lastInPane = null;
    const target = event.target;
    if (!(target instanceof Element) || !(target.closest(CONTENT_SELECTOR) || inStripOrMenu(target))) lastInContent = null;
  };
  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("pointerdown", onPointerDown, true);
  return () => {
    doc.removeEventListener("focusin", onFocusIn, true);
    doc.removeEventListener("pointerdown", onPointerDown, true);
    lastInContent = null;
  };
}

/**
 * A column merging into another's tab bar, or coming back from it (squeeze.ts), takes the focus from what had it
 * there: the merged column goes inert and out of sight, and a tab's body moves between panes. Call as the merges
 * change. Once the new layout is on screen, unless the focus has landed somewhere already: the element that had it
 * gets it back where it is on screen (a composer now in the host's body); else its tab does, in the bar it is in now
 * (the merged bar), or, where neither can take it (All tabs gone, a tab the bar's fit hides), the tab in front of
 * its pane as on screen. Always without
 * scrolling: nothing scrolls the row to bring it into view.
 */
export function keepFocusThroughMerge(): void {
  if (typeof document === "undefined" || typeof requestAnimationFrame === "undefined") return;
  const active = document.activeElement;
  const had = active instanceof HTMLElement && active !== document.body && active.closest("[data-workspace-pane]") ? active : lastInPane;
  if (!had) return;
  const paneId = had.closest("[data-workspace-pane]")?.getAttribute("data-workspace-pane") ?? null;
  const tabId = tabOfElement(had);
  requestAnimationFrame(() => {
    const now = document.activeElement;
    if (now === had && onScreen(had)) return;
    if (now && now !== document.body && now !== had && !now.closest("[inert]")) return;
    if (onScreen(had)) had.focus({ preventScroll: true });
    if (document.activeElement !== had) focusTab(tabId);
    // Neither can take it (a bar's own button that went, All tabs; a tab the bar's fit put in All tabs): the tab in
    // front of the pane it was in, or of the pane that pane is merged into now.
    if (!document.activeElement || document.activeElement === document.body) focusTab(paneId ? shownFrontOfPaneId(paneId) : null);
  });
}

/** The tab `element` is part of: its body, its tool row, or its tab in a bar. */
function tabOfElement(element: Element): TabId | null {
  const part = element.closest<HTMLElement>(`${CONTENT_SELECTOR}, [data-slot=tab][data-tab-value]`);
  const id = part?.dataset.workspaceTabBody ?? part?.dataset.workspaceTabToolRow ?? part?.getAttribute("data-tab-value");
  return id ? asTabId(id) : null;
}

/** In the document, in a pane, and not in a part out of sight or out of reach (a merged column, a folded body). */
function onScreen(element: HTMLElement): boolean {
  return element.isConnected && element.closest("[data-workspace-pane]") !== null && element.closest("[inert], [hidden]") === null;
}
