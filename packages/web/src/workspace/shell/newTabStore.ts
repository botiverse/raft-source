import { asTabId } from "../tabId";
import type { TabId } from "../tabId";
import { tabKeyOf } from "../tabModule";
import type { TabKey } from "../tabModule";
import type { PaneObjectRef } from "../openObject";
import { anchorOf, focusWorkspacePane, newId, openWorkspaceTab, placeOf, update, useWorkspaceTabsStore, withAnchor } from "./tabsStore";
import type { PaneTarget, ShellTab } from "./tabsStore";

/**
 * The New tab's changes to the shell's state (#proj-workspace:#490; tabs-and-panes.md, New tab): adding one, and
 * what choosing a result on it does to the tabs. tabsStore.ts keeps the rest (closing a New tab isn't remembered;
 * Recently seen).
 */

/**
 * A New tab (tabs-and-panes.md, New tab): added at the end of `target`'s pane (the side pane, made if there is none),
 * in front, its pane focused and the last used; one per call, so several may be open. Shows its pane while another
 * is maximized. Returns it, or null where nothing anchors the tabs or its module isn't registered.
 */
export function addWorkspaceNewTab(anchor: string, target: PaneTarget): TabId | null {
  const ref: PaneObjectRef = { kind: "newTab", id: newId() };
  const key = tabKeyOf(ref);
  if (!useWorkspaceTabsStore.getState().scope || !key) return null;
  const { tabId } = openWorkspaceTab(anchor, target, ref, key);
  const place = placeOf(useWorkspaceTabsStore.getState(), tabId);
  if (place) focusWorkspacePane(anchor, place.pane.id);
  return tabId;
}

/**
 * ↩ or a click on a New tab's result: the New tab becomes the object's tab, in place (its place in its pane, in
 * front where it was). A new tab, with a new TabId; the New tab goes without being remembered as closed. Returns the
 * object's tab, or null where `newTab` is no New tab.
 */
export function replaceWorkspaceNewTab(newTab: TabId, ref: PaneObjectRef, key: TabKey): TabId | null {
  const state = useWorkspaceTabsStore.getState();
  const place = placeOf(state, newTab);
  if (!place || state.tabs[newTab]?.kind !== "newTab") return null;
  const tabId = asTabId(newId());
  update(place.anchor, (s) => {
    const entry = anchorOf(s, place.anchor);
    const tabs: Record<TabId, ShellTab> = { ...s.tabs, [tabId]: { tabId, kind: ref.kind, key, anchor: place.anchor, ref, openSeq: 1, lastSeenAt: null } };
    delete tabs[newTab];
    const published = { ...s.published };
    delete published[newTab];
    const panes = entry.panes.map((pane) => (pane.id === place.pane.id
      ? { ...pane, tabIds: pane.tabIds.map((each) => (each === newTab ? tabId : each)), front: pane.front === newTab ? tabId : pane.front }
      : pane));
    return { tabs, published, anchors: withAnchor(s, place.anchor, { ...entry, panes }) };
  });
  return tabId;
}

/**
 * ⌥↩, a ⌘ click or a middle click on a New tab's result: the object's tab opens in the background right after the
 * New tab, after those already opened from it (several in order), and the New tab stays in front. Returns it, or
 * null where `newTab` is no tab.
 */
export function openWorkspaceTabAfter(newTab: TabId, ref: PaneObjectRef, key: TabKey): TabId | null {
  const state = useWorkspaceTabsStore.getState();
  const place = placeOf(state, newTab);
  if (!place) return null;
  const tabId = asTabId(newId());
  update(place.anchor, (s) => {
    const entry = anchorOf(s, place.anchor);
    const pane = entry.panes.find((each) => each.id === place.pane.id);
    if (!pane) return null;
    let at = pane.tabIds.indexOf(newTab) + 1;
    while (at < pane.tabIds.length && s.tabs[pane.tabIds[at]!]?.opener === newTab) at += 1;
    const tabIds = [...pane.tabIds.slice(0, at), tabId, ...pane.tabIds.slice(at)];
    const tab: ShellTab = { tabId, kind: ref.kind, key, anchor: place.anchor, ref, openSeq: 1, lastSeenAt: null, opener: newTab };
    return { tabs: { ...s.tabs, [tabId]: tab }, anchors: withAnchor(s, place.anchor, { ...entry, panes: entry.panes.map((each) => (each.id === pane.id ? { ...pane, tabIds } : each)) }) };
  });
  return tabId;
}

