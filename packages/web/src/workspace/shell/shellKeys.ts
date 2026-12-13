import { create } from "zustand";

import { useEffect } from "react";

import { useShortcut } from "../../features/shortcuts/useShortcut";
import { appPagesShownInTabs, pageRequestRule, subscribePageViewPlace } from "../../features/webPreview/pageViewPlace";
import { isModalLayerOpen, pressShortcutKey } from "../../features/shortcuts/dispatcher";
import { registerWorkspaceTabKeys } from "../../features/webPreview/workspaceTabKeys";
import type { WorkspaceTabKey } from "../../features/webPreview/workspaceTabKeys";
import { isSecondaryServerView } from "../../host/serverViews";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { isElectronDesktopShell } from "../../utils/desktopShell";
import { asTabId } from "../tabId";
import type { TabId } from "../tabId";
import { addNewTab } from "../newTab/newTabFocus";
import { focusTab, keepFocusThrough } from "./keepFocus";
import { isMergedPane, maximizeTargetOf, onScreenPane, showMergedTab, shownFrontOf, toggleMaximizeShowing } from "./squeeze";
import {
  closeWorkspaceTab,
  columnsOf,
  focusWorkspacePane,
  frontWorkspaceTab,
  keyPaneOf,
  maximizedPaneOf,
  reopenClosedWorkspaceTab,
  useWorkspaceTabsStore,
} from "./tabsStore";

/**
 * The shell's keys (raft-design tabs-and-panes.md, Keyboard, as decided in raft-design #1513), registered in the
 * shortcut registry (features/shortcuts/registry.ts, group "tabs") so they show in the keyboard shortcuts list:
 *
 * - The desktop app only (`desktopAppOnly`; in a browser these are the browser's): ⌘W closes the front tab of the
 *   pane last used; ⌘⇧T reopens the last closed tab; ⌃Tab / ⌃⇧Tab (on a Mac also ⌘⌥→ / ⌘⌥←) the next or
 *   previous tab of that pane; F6 / ⇧F6 the next or previous pane, marked once with the located highlight.
 *   ⌘W yields to anything smaller that is open: a lightbox or a preview ("close-preview", a modal layer, hides this
 *   global command) or a dialog; with no tab left it does nothing more, never closing the window.
 * - Both: ⌘↩ maximizes or restores the pane focus is in, never in a text field (its scope is `workspacePane`, the
 *   pane's element; a composer's ⌘↩ inside a pane is its own, a scope further in).
 * - The desktop app only: ⌘T, a New tab at the end of the pane last used (the side pane where there is none), as +
 *   does (#proj-workspace:#490).
 * No key picks a tab by its place: ⌘1…⌘9 stay Switch workspace. Every key acts on the main window's shell only: a key typed in an object window is left alone.
 *
 * Raft Desktop (#proj-workspace:#479): while these keys are registered the shell is told the tabs take the tab keys
 * (raftDesktop.paneFocus.setTabKeys). It then keeps ⌘W from its menu's Close Window, which would close the window,
 * and hands it back as the host command "close-tab", run as ⌘W pressed where the focus is (hostCommands.ts), so the
 * order above holds and a frame with the focus (an Artifact's) can't let the window close. And a tab key pressed in a
 * page tab's own page (a native view, whose keys this document never hears) comes as a workspace tab key for the tab
 * that shows that page (`runPageTabKey`).
 */

/** F6's mark on the pane it moved to: a new `seq` each time (raft-ui `useLocated`). */
export const useLocatedPane = create<{ paneId: string | null; seq: number }>(() => ({ paneId: null, seq: 0 }));

/** A key typed in the main window's document (not an object window's). */
function inMainDocument(event: KeyboardEvent): boolean {
  const target = event.target as { ownerDocument?: Document | null; nodeType?: number } | null;
  const doc = target?.nodeType === 9 ? (target as unknown as Document) : target?.ownerDocument ?? document;
  return doc === document;
}

function currentEntry() {
  const { anchor, anchors } = useWorkspaceTabsStore.getState();
  return anchor ? { anchor, entry: anchors[anchor] } : null;
}

/**
 * ⌘W: the front tab of the pane last used. Taken even with none, so it never closes the window. A lightbox, a
 * preview or a dialog open is a modal layer of the registry: this global command isn't offered the key under it.
 */
export function closeFrontTabFromKey(event: KeyboardEvent): boolean {
  if (!inMainDocument(event)) return false;
  const pane = keyPaneOnScreen();
  // The tab in front there: a merged tab chosen in the pane, in a narrow window (squeeze.ts), else its own.
  const front = pane ? shownFrontOf(pane) : null;
  if (pane && front) {
    const hadFocus = paneHasFocus(pane.id);
    closeWorkspaceTab(front);
    if (hadFocus) requestAnimationFrame(() => {
      const now = keyPaneOnScreen();
      focusTab(now ? shownFrontOf(now) : null);
    });
  }
  return true;
}

/** ⌘T: a New tab at the end of the pane last used, or of the side pane (made where there is none). */
export function newTabFromKey(event: KeyboardEvent): boolean {
  if (!inMainDocument(event)) return false;
  const current = currentEntry();
  if (!current) return false;
  const pane = keyPaneOnScreen();
  addNewTab(current.anchor, pane ? { pane: pane.id } : "side");
  return true;
}

/** ⌘⇧T. */
export function reopenTabFromKey(event: KeyboardEvent): boolean {
  if (!inMainDocument(event)) return false;
  const current = currentEntry();
  if (current) reopenClosedWorkspaceTab(current.anchor);
  return true;
}

function paneHasFocus(paneId: string): boolean {
  return document.activeElement?.closest("[data-workspace-pane]")?.getAttribute("data-workspace-pane") === paneId;
}

/** The pane the tab keys act on (keyPaneOf), or, merged in a narrow window, the pane it is merged into (squeeze.ts). */
function keyPaneOnScreen() {
  const entry = currentEntry()?.entry;
  return onScreenPane(keyPaneOf(entry), entry?.panes ?? []);
}

/** ⌃Tab / ⌃⇧Tab: the next or previous tab of the pane last used, round. */
export function stepTabFromKey(event: KeyboardEvent, step: 1 | -1): boolean {
  if (!inMainDocument(event)) return false;
  const pane = keyPaneOnScreen();
  if (!pane || pane.tabIds.length === 0) return false;
  const at = pane.front ? pane.tabIds.indexOf(pane.front) : -1;
  const next = pane.tabIds[(at + step + pane.tabIds.length) % pane.tabIds.length]!;
  const hadFocus = paneHasFocus(pane.id);
  showMergedTab(pane.id, null);
  frontWorkspaceTab(next);
  if (hadFocus) focusTab(next);
  return true;
}

/** F6 / ⇧F6: the next or previous pane on screen (left to right, top to bottom), focused on its front tab and marked once. */
export function stepPaneFromKey(event: KeyboardEvent, step: 1 | -1): boolean {
  if (!inMainDocument(event)) return false;
  const current = currentEntry();
  const entry = current?.entry;
  if (!current || !entry || entry.panes.length === 0) return false;
  const maximized = maximizedPaneOf(entry);
  // On screen: a merged column's panes aren't (their tabs are in the pane they are merged into).
  const panes = maximized ? entry.panes.filter((pane) => pane.id === maximized) : columnsOf(entry.panes).flatMap((column) => column.panes).filter((pane) => !isMergedPane(pane.id));
  const from = panes.findIndex((pane) => pane.id === (entry.focusedPane ?? entry.lastPane));
  const to = from < 0 ? (step > 0 ? 0 : panes.length - 1) : (from + step + panes.length) % panes.length;
  const pane = panes[to]!;
  focusWorkspacePane(current.anchor, pane.id);
  const front = shownFrontOf(pane);
  focusTab(front);
  // A folded pane unfolds as it is used, laid out anew: the keyboard follows its tab there.
  requestAnimationFrame(() => {
    if (!document.activeElement || document.activeElement === document.body) focusTab(front);
  });
  useLocatedPane.setState((s) => ({ paneId: pane.id, seq: s.seq + 1 }));
  return true;
}

/** ⌘↩: maximize or restore the pane the key was pressed in (or, with the focus fallen to the page, the focused one). */
export function toggleMaximizeFromKey(event: KeyboardEvent): boolean {
  const target = event.target instanceof Element ? event.target : null;
  const paneId = target?.closest("[data-workspace-pane]")?.getAttribute("data-workspace-pane") ?? currentEntry()?.entry?.focusedPane ?? null;
  if (!paneId) return false;
  keepFocusThrough(() => toggleMaximizeShowing(paneId), { paneId: maximizeTargetOf(paneId) });
  return true;
}

/** The pane of the current anchor that holds `tabId`. */
function paneHolding(tabId: TabId) {
  const pane = currentEntry()?.entry?.panes.find((each) => each.tabIds.includes(tabId));
  return pane ? { pane } : null;
}

/**
 * A tab key pressed in the page of a page tab or an App tab (Raft Desktop's native view): it acts on the tab that
 * shows that page, as the same key does in the pane: close it, the tab after or before it in its pane, reopen the
 * last closed tab. The shell gave the keyboard to this page first; the tab in front then takes it in the bar. An
 * App's page shown in the main area, not in a tab: nothing.
 */
export function runPageTabKey(key: WorkspaceTabKey): void {
  // Something modal is open over the tabs (a lightbox): it comes first, as on the page's own ⌘W; the other keys wait.
  if (isModalLayerOpen(document)) {
    if (key.command === "close-tab") pressShortcutKey("close-tab");
    return;
  }
  const rule = pageRequestRule(key.owner);
  if (rule.rule !== "workspaceTab" || rule.tabId === null) return;
  if (key.command === "reopen-tab") {
    // The anchor's last closed tab, wherever this page's own tab is.
    const current = currentEntry();
    const reopened = current ? reopenClosedWorkspaceTab(current.anchor) : null;
    // The keyboard left the page for this one: it goes to the tab brought back.
    if (reopened) requestAnimationFrame(() => focusTab(reopened));
    return;
  }
  const tabId = asTabId(rule.tabId);
  const held = paneHolding(tabId);
  if (!held) return;
  const { pane } = held;
  switch (key.command) {
    case "close-tab":
      closeWorkspaceTab(tabId);
      requestAnimationFrame(() => focusTab(currentEntry()?.entry?.panes.find((each) => each.id === pane.id)?.front ?? keyPaneOf(currentEntry()?.entry)?.front));
      return;
    case "next-tab":
    case "previous-tab": {
      const step = key.command === "next-tab" ? 1 : -1;
      const at = pane.tabIds.indexOf(tabId);
      const next = pane.tabIds[(at + step + pane.tabIds.length) % pane.tabIds.length]!;
      frontWorkspaceTab(next);
      focusTab(next);
      return;
    }
  }
}

/** How many shells hold the tab keys now: the shell is told when the first takes them and when the last gives them back. */
let tabKeyHolders = 0;
let releaseTabKeyRunner: (() => void) | null = null;

/** Raft Desktop: tell the shell the tabs take the tab keys; returns the give-back. A server's page laid over the window has no keys of its own there. */
function holdTabKeys(): () => void {
  const bridge = getDesktopBridge()?.paneFocus;
  if (!bridge?.setTabKeys || isSecondaryServerView()) return () => {};
  if (tabKeyHolders++ === 0) {
    // Which Apps show as tabs, again whenever that changes: only their pages hand their tab keys over.
    let told: string | null = null;
    const tell = () => {
      const appTabs = appPagesShownInTabs();
      const next = appTabs.join("\n");
      if (next === told) return;
      told = next;
      bridge.setTabKeys?.(true, appTabs);
    };
    const unregister = registerWorkspaceTabKeys(runPageTabKey);
    const unsubscribe = subscribePageViewPlace(tell);
    tell();
    releaseTabKeyRunner = () => {
      unregister();
      unsubscribe();
    };
  }
  return () => {
    if (--tabKeyHolders > 0) return;
    releaseTabKeyRunner?.();
    releaseTabKeyRunner = null;
    bridge.setTabKeys?.(false);
  };
}

export function useShellKeys(): void {
  const desktop = isElectronDesktopShell();
  useEffect(() => (desktop ? holdTabKeys() : undefined), [desktop]);
  useShortcut("close-tab", closeFrontTabFromKey, { enabled: desktop, phase: "bubble" });
  useShortcut("new-tab", newTabFromKey, { enabled: desktop, phase: "bubble" });
  useShortcut("reopen-tab", reopenTabFromKey, { enabled: desktop, phase: "bubble" });
  useShortcut("next-tab", (event) => stepTabFromKey(event, 1), { enabled: desktop, phase: "bubble" });
  useShortcut("next-tab-other", (event) => stepTabFromKey(event, 1), { enabled: desktop, phase: "bubble" });
  useShortcut("previous-tab", (event) => stepTabFromKey(event, -1), { enabled: desktop, phase: "bubble" });
  useShortcut("previous-tab-other", (event) => stepTabFromKey(event, -1), { enabled: desktop, phase: "bubble" });
  useShortcut("next-pane", (event) => stepPaneFromKey(event, 1), { enabled: desktop, phase: "bubble" });
  useShortcut("previous-pane", (event) => stepPaneFromKey(event, -1), { enabled: desktop, phase: "bubble" });
  useShortcut("maximize-pane", toggleMaximizeFromKey, { phase: "bubble" });
}
