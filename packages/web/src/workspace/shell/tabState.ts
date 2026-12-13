import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";

import type { PaneObjectKind } from "../openObject";
import type { TabId } from "../tabId";
import type { TabState } from "../tabModule";
import { useSqueezeStore } from "./squeeze";
import { maximizedPaneOf, placeOf, useWorkspaceTabsStore } from "./tabsStore";

/**
 * What a module knows about its tab (tabModule.ts TabState), from the shell's
 * store, live. `visible`: in front of its pane, in the anchor on screen.
 * `paneFocused`: its pane is the anchor's focused one, on screen.
 * `maximized`: its pane is the maximized one; a tab of a pane another pane's
 * maximize hides isn't `visible`. Squeezed (squeeze.ts): a merged tab
 * chosen in the pane it is merged into is `front` and `visible` there; a tab
 * of a merged column, of a folded pane, or of a pane showing a merged tab in
 * place of its own isn't `visible`. No pane beside a list yet: `beside` is
 * false, `layout` is "wide".
 */
export function useTabState(tabId: TabId): TabState<PaneObjectKind> | null {
  const tab = useWorkspaceTabsStore((s) => s.tabs[tabId]);
  const where = useWorkspaceTabsStore(useShallow((s) => {
    const place = placeOf(s, tabId);
    if (!place) return null;
    const current = s.anchor === place.anchor;
    const entry = s.anchors[place.anchor];
    const maximizedPane = maximizedPaneOf(entry);
    return {
      paneId: place.pane.id,
      front: place.pane.front === tabId,
      focused: current && entry?.focusedPane === place.pane.id,
      current,
      maximized: maximizedPane === place.pane.id,
      hidden: maximizedPane !== null && maximizedPane !== place.pane.id,
    };
  }));
  const paneId = where?.paneId ?? null;
  const squeezed = useSqueezeStore(useShallow((s) => {
    const host = Object.keys(s.shown).find((each) => s.shown[each] === tabId) ?? null;
    return {
      host,
      // Chosen where it is merged: in front there, on screen unless that pane is folded.
      chosen: host !== null,
      chosenShown: host !== null && !s.folded[host],
      // Its own pane out of sight, or showing a merged tab in its place.
      paneHidden: paneId !== null && (s.hostOf[paneId] !== undefined || s.folded[paneId] === true || s.shown[paneId] !== undefined),
    };
  }));
  const front = (where?.front ?? false) || squeezed.chosen;
  // Shown where it is merged, its pane is the one it shows in.
  const hostFocused = useWorkspaceTabsStore((s) => squeezed.host !== null && s.anchor !== null && s.anchors[s.anchor]?.focusedPane === squeezed.host);
  const onScreen = squeezed.chosenShown || ((where?.front ?? false) && !squeezed.paneHidden);
  const current = where?.current ?? false;
  const focused = (where?.focused ?? false) || hostFocused;
  const maximized = where?.maximized ?? false;
  const hidden = where?.hidden ?? false;
  const ref = tab?.ref;
  const openSeq = tab?.openSeq ?? 0;
  const present = tab !== undefined && where !== null;
  return useMemo(() => (present && ref
    ? { tabId, ref, openSeq, beside: false, front, visible: onScreen && current && !hidden, paneFocused: focused, maximized, layout: "wide" } as TabState<PaneObjectKind>
    : null), [current, focused, front, hidden, maximized, onScreen, openSeq, present, ref, tabId]);
}

/**
 * Native events the shell already turned into a pane's focus (a press or a
 * focus inside a pane, or inside a tab's portaled content, React's handlers):
 * the document's listener leaves them alone. Escape key events carry the tab
 * whose content they came from.
 */
const focusEvents = new WeakSet<Event>();
const keyTabs = new WeakMap<Event, TabId>();

export function markPaneFocusEvent(event: Event): void {
  focusEvents.add(event);
}

export function isPaneFocusEvent(event: Event): boolean {
  return focusEvents.has(event);
}

export function markTabKeyEvent(event: Event, tabId: TabId): void {
  if (!keyTabs.has(event)) keyTabs.set(event, tabId);
}

export function tabOfKeyEvent(event: Event): TabId | undefined {
  return keyTabs.get(event);
}

/**
 * handFocus (tabModule.ts TabMenuProps / TabToolRowProps): an item that moved
 * focus on (a dialog, a find bar) says so, and the shell doesn't put focus back
 * on the tab when its menu closes. Read once, as the menu closes.
 */
const handedFocus = new Set<TabId>();

export function handTabFocus(tabId: TabId): void {
  handedFocus.add(tabId);
}

export function takeHandedFocus(tabId: TabId): boolean {
  return handedFocus.delete(tabId);
}
