import { useEffect, useState } from "react";
import type { DesktopWebPreviewBridge, DesktopWebPreviewState, DesktopWebPreviewTabListBridge, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";
import { useAuthStore } from "../../store/authStore";
import { useServerStore } from "../../store/serverStore";
import { isSecondaryServerView } from "../../host/serverViews";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { mirrorBrowserRecent } from "./browserRecentStore";
import { mirrorBrowserTabsList } from "./browserTabsStore";

/**
 * Whether a card button's `open: "beside"` opens the web preview's sandboxed
 * frame on this page. Not on a server's page laid over a Raft Desktop window
 * (host/serverViews): the shell gives that page no built-in browser, and its
 * links open in the system browser, not in a frame.
 */
export function webPreviewOpensBeside(): boolean {
  return !isSecondaryServerView();
}

/**
 * The desktop shell's native browser view for the web preview, or null: only
 * in Raft Desktop with raftDesktop.webPreview (shells before it lack it).
 * Null: the panel keeps its sandboxed frame.
 */
export function desktopWebPreviewView(): DesktopWebPreviewBridge | null {
  return getDesktopBridge()?.webPreview ?? null;
}

/**
 * The built-in browser's tabs, or null: the native view above on a shell that
 * has `webPreview.tabs`. Null on an older shell (the one page, through the
 * view's own methods) and in a browser.
 */
export function desktopBrowserTabs(): DesktopWebPreviewTabsBridge | null {
  return desktopWebPreviewView()?.tabs ?? null;
}

let followedList: DesktopWebPreviewTabListBridge | null = null;
let unfollowAccount: (() => void) | null = null;
let unfollowServer: (() => void) | null = null;

/**
 * The tab store mirrors the shell's list for whoever is signed in, from now
 * on and for the rest of the page's life: it follows the auth store itself,
 * not a component's effect. A sign-out that unmounts the panel in the same
 * commit runs no effect of that panel, and the shell drops the list on every
 * sign-out: the mirror must end then, so that the same account signing in
 * again asks for its list again (the shell hears a page only once it asks).
 * Also mirrors the shell's per-(account, server) recent pages (#proj-workspace:#445).
 */
export function followBrowserTabsAccount(list: DesktopWebPreviewTabListBridge | null): void {
  // An older shell: the store stays the list.
  if (!list) return;
  const sync = () => {
    const account = useAuthStore.getState().user?.id ?? null;
    const serverId = useServerStore.getState().current?.id ?? null;
    mirrorBrowserTabsList(list, account);
    mirrorBrowserRecent(list.recent ?? null, account, serverId);
  };
  if (followedList !== list) {
    unfollowAccount?.();
    unfollowServer?.();
    followedList = list;
    unfollowAccount = useAuthStore.subscribe(sync);
    unfollowServer = useServerStore.subscribe(sync);
  }
  sync();
}

/**
 * On a shell that keeps the tab list itself (`tabs.list`, #proj-workspace:#295)
 * the tab store mirrors it for the signed-in account, from the first channel
 * panel on (followBrowserTabsAccount). Nothing on an older shell: the store
 * stays the list.
 */
export function useBrowserTabsList(tabs: DesktopWebPreviewTabsBridge | null): void {
  const list = tabs?.list ?? null;
  useEffect(() => {
    followBrowserTabsAccount(list);
  }, [list]);
}

/** The view's page as the shell reports it; null until its first report. */
export function useDesktopWebPreviewState(bridge: DesktopWebPreviewBridge | null): DesktopWebPreviewState | null {
  const [state, setState] = useState<DesktopWebPreviewState | null>(null);
  useEffect(() => {
    if (!bridge) return;
    return bridge.onState(setState);
  }, [bridge]);
  return state;
}
