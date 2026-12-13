import type { TabId } from "../tabId";
import { addWorkspaceNewTab } from "../shell/newTabStore";
import type { PaneTarget } from "../shell/tabsStore";

/** New tabs just added, whose field takes the focus once they show. */
const focusOnShow = new Set<TabId>();

/**
 * + at the end of a tab bar, or ⌘T in the desktop app (tabs-and-panes.md, New tab): a New tab at the end of
 * `target`'s pane, in front, its field taking the focus once it shows. One per call.
 */
export function addNewTab(anchor: string, target: PaneTarget): TabId | null {
  const tabId = addWorkspaceNewTab(anchor, target);
  if (tabId) focusOnShow.add(tabId);
  return tabId;
}

/** Whether the New tab `tabId` was just added and its field should take the focus; asked once. */
export function takeNewTabFocus(tabId: TabId): boolean {
  return focusOnShow.delete(tabId);
}
