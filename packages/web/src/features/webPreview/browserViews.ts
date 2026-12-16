import { isPageTabOwner, isRailBrowserOwner } from "@botiverse/raft-shared";
import type { DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

import { trackWebPreviewOpened } from "../../analytics/webPreview";
import { useServerStore } from "../../store/serverStore";
import { browserOf, browserTabsListInShell, useBrowserTabsStore } from "./browserTabsStore";
import { installedAppFor } from "./installedApps";
import { openRailAppRequest } from "./railAppTabs";
import { openWebPreviewInNewTab } from "./webPreviewStore";
import { openObject } from "../../workspace/openObject";
import type { OpenOptions, PageObjectRef } from "../../workspace/openObject";
import { openerTabOf, registerPageRequestOpener } from "./pageOpener";
import { runWorkspaceTabKey } from "./workspaceTabKeys";
import { pageRequestRule } from "./pageViewPlace";
import { asTabId } from "../../workspace/tabId";

/**
 * Keeps the shell's native views (raftDesktop.webPreview.tabs, one per tab)
 * in step with the built-in browser's tab list (browserTabsStore). The list
 * says what should exist; this module asks the shell for exactly that, and
 * nothing in the UI talks to the shell about a tab's life directly.
 *
 * What is alive when:
 * - Views exist only for the conversation on screen (a channel panel that
 *   hosts the side window is mounted: `attach`). Leaving it destroys every
 *   view (`closeAll`); the tab list stays, and coming back loads the tab in
 *   front again at its last address (its Back / Forward history is gone).
 * - A tab's view is made when the tab first comes to the front, and then kept
 *   until the tab closes: switching tabs keeps each page as it was.
 * - Only the tab in front shows, and only while the browser's panel is on
 *   screen (`setShowing`): parked behind the Artifact, every view is hidden
 *   (`activate(null)`) but none is destroyed.
 *
 * A pinned tab (#proj-workspace:#297) is the window's: the shell keeps its
 * view when the window leaves a conversation, and this module presents a
 * conversation with no tabs of its own while the pinned tabs' panel is open.
 *
 * Find in page (#proj-workspace:#292) follows the same rule: the list's find
 * field (`find`) says what should be searched, and this module asks the
 * shell for exactly that: a search while the field's tab is in front and its
 * panel on screen, from the first match when the text changes, the next or
 * previous match when asked, again when its page finishes loading, and none
 * otherwise. A shell that predates it is asked nothing.
 *
 * On a shell that keeps the tab list itself (`tabs.list`,
 * #proj-workspace:#295) the views are the shell's to make and destroy, by the
 * same rules. This module then only says which conversation's browser the
 * window is on and whether its panel is on screen (`list.present`); after a
 * reload of this page that is what takes the views, still alive, back.
 * Where the shell can mute a tab (`setMuted`) it is told this web shows the
 * speaker on a tab (`backgroundMedia`, #proj-workspace:#299): a tab behind
 * plays on and is heard, a page that plays outlives the conversation left
 * (while it plays), and switching away from a playing video puts it in
 * picture-in-picture, as Chrome does (apps/desktop webPreviewPlayback.ts).
 * Where the shell says what the kept pages of a conversation left do
 * (`list.onInUse`) it is told this web marks it on the conversation's sidebar
 * row (`inUseMarks`): a page using the microphone or the camera then
 * outlives the conversation left too (under the same rules), while that
 * conversation has a row in the sidebar on screen (`setMarkable`, from
 * browserTabsStore), where it would otherwise be closed, unseen and unmarked.
 */

let bridge: DesktopWebPreviewTabsBridge | null = null;
let unsubscribeState: (() => void) | null = null;
let unsubscribeRequest: (() => void) | null = null;
let unsubscribeStore: (() => void) | null = null;
let unsubscribeServer: (() => void) | null = null;
let unsubscribeFound: (() => void) | null = null;
/** The search the shell was last asked for: whose, its tab, its text, the list's `step` it was at, and whether its page was loading then. */
let searching: { owner: string; tabId: string; text: string; step: number; loading: boolean } | null = null;
/** The conversations whose channel panel is mounted, each with how many mounts hold it. */
const attached = new Map<string, number>();
/**
 * The browser panels (placeholders) that say they are on screen, oldest first, one entry per panel: two can be mounted
 * at once (an App's page in the main area and the conversation's browser a link out of it opened beside,
 * #triage:#792). The last one shows; when it goes, the one before it, still mounted, shows again.
 */
const showers: string[] = [];
/** The conversation whose browser panel (its placeholder) is on screen: the last of `showers`. */
let showing: string | null = null;
/** Whose views the shell holds now. */
let owner: string | null = null;
/** The tabs with a view, each with the `navigation` its address was last sent at. */
const live = new Map<string, number>();
/** The tab the shell was last told to show. */
let shown: string | null = null;
/** What a shell that keeps the list was last told (`present`): the owner and whether its panel is on screen. */
let presented: string | null = null;

/** What this web shows of the pages the shell keeps (`present`'s options): a speaker on a tab, the row's mark, and the current Server. */
function presentOptions(tabs: DesktopWebPreviewTabsBridge): { backgroundMedia: boolean; inUseMarks: boolean; serverId?: string | null } {
  const serverId = useServerStore.getState().current?.id ?? null;
  return {
    backgroundMedia: tabs.setMuted !== undefined,
    inUseMarks: tabs.list?.onInUse !== undefined && tabs.list.setMarkable !== undefined,
    ...(serverId !== null ? { serverId } : null),
  };
}

/**
 * The attached conversation with a browser; of several (two channel panels), the one whose panel shows (`showing`),
 * else one whose panel is on screen (`showers`) before one parked (an App's page in the main area before the side
 * browser behind an Artifact, #triage:#792), then the one in front last. `showing` first: with an App's page and the
 * side browser both on screen, a click back on the App's page brings its browser to the front (`frontAt`), and the
 * owner presented must still be the one whose panel shows, or neither page is (#triage:#792).
 */
function wantedOwner(): string | null {
  // A conversation with no tabs of its own has the pinned tabs' browser, while their panel is open (browserOf).
  const state = useBrowserTabsStore.getState();
  const rank = (conversationId: string): number => (conversationId === showing ? 2 : showers.includes(conversationId) ? 1 : 0);
  let wanted: string | null = null;
  let wantedRank = -1;
  for (const conversationId of attached.keys()) {
    const browser = browserOf(state, conversationId);
    if (!browser) continue;
    const at = rank(conversationId);
    if (at > wantedRank || (at === wantedRank && browser.frontAt > browserOf(state, wanted!)!.frontAt)) {
      wanted = conversationId;
      wantedRank = at;
    }
  }
  return wanted;
}

/** The shell's search is what the find field of the browser on screen says (the tab in front's, with a text). */
function reconcileFind(): void {
  if (!bridge?.find || !bridge.stopFind) return;
  const state = useBrowserTabsStore.getState();
  const browser = owner !== null ? browserOf(state, owner) : null;
  const open = owner !== null ? state.find[owner] : undefined;
  // The field is its tab's: it goes with the tab (this runs again for the change; nothing below is left to do then).
  if (owner !== null && open && browser && !browser.tabs.some((each) => each.id === open.tabId)) {
    state.closeFind(owner);
    return;
  }
  const find = showing === owner ? open : undefined;
  const tab = find && browser?.activeId === find.tabId ? browser.tabs.find((each) => each.id === find.tabId) : undefined;
  const wanted = owner !== null && find && tab && tab.url !== null && find.text !== "" ? find : null;
  if (searching && (!wanted || wanted.tabId !== searching.tabId || owner !== searching.owner)) {
    bridge.stopFind(searching.tabId, false);
    searching = null;
  }
  if (!wanted || !tab || owner === null) return;
  // From the first match for a text that changed, and again once the searched page finished loading (a navigation,
  // a reload: the marks went with the page before); else the next or previous match when one was asked.
  if (!searching || searching.text !== wanted.text || (searching.loading && !tab.loading)) bridge.find(wanted.tabId, wanted.text, { forward: true, fresh: true });
  else if (searching.step !== wanted.step) bridge.find(wanted.tabId, wanted.text, { forward: wanted.forward, fresh: false });
  searching = { owner, tabId: wanted.tabId, text: wanted.text, step: wanted.step, loading: tab.loading };
}

function reconcile(): void {
  reconcileViews();
  reconcileFind();
}

function reconcileViews(): void {
  if (!bridge) return;
  // The mirror ended (a sign-out) with a browser still presented: the shell is told the window is on none, on the
  // list's own channel (it does not hear `closeAll` from a page whose list it keeps), so no page of the account
  // that left stays painted or audible.
  const mirroring = browserTabsListInShell();
  const wanted = mirroring || presented === null ? wantedOwner() : null;
  if (bridge.list && (mirroring || presented !== null)) {
    owner = wanted;
    const serverId = useServerStore.getState().current?.id ?? null;
    const next = `${showing === wanted}:${wanted ?? ""}:${serverId ?? ""}`;
    if (wanted === null ? presented === null : next === presented) return;
    presented = wanted === null ? null : next;
    // This web shows the speaker on a tab where the shell can mute one: a tab behind plays on, heard (#299); and the
    // row's mark where the shell says what kept pages do.
    bridge.list.present(wanted, wanted !== null && showing === wanted, presentOptions(bridge));
    return;
  }
  if (wanted !== owner) {
    if (owner !== null) bridge.closeAll();
    live.clear();
    shown = null;
    owner = wanted;
  }
  if (owner === null) return;
  const browser = useBrowserTabsStore.getState().browsers[owner]!;
  for (const tabId of live.keys()) {
    if (browser.tabs.some((tab) => tab.id === tabId)) continue;
    bridge.close(tabId);
    live.delete(tabId);
    if (shown === tabId) shown = null;
  }
  for (const tab of browser.tabs) {
    if (tab.url === null) continue;
    const sent = live.get(tab.id);
    // A view is made for the tab in front; one that exists follows each address asked of it.
    if (sent === undefined ? tab.id !== browser.activeId : tab.navigation <= sent) continue;
    bridge.open(owner, tab.id, tab.url);
    live.set(tab.id, tab.navigation);
  }
  const front = showing === owner && live.has(browser.activeId) ? browser.activeId : null;
  if (front !== shown) {
    bridge.activate(front);
    shown = front;
  }
}

/**
 * A link out of a Raft App's tab (the shell's `open-tab` with `outsideApp`; DS navigation.md, "Keep a place to what it
 * is"), laid out with workspace tabs off: never in the App's tab, which keeps the App's page. A link to an installed
 * App opens as that App's tab, as from every other entry, except that a tab already on that address loads it again:
 * the page asked for it (`byPage`, #proj-workspace:#518); another site only gets here once the one link decision
 * (pageLinkOpener, #proj-workspace:#506) has sent it to Raft (How web links open, the first-time question): a tab of its
 * own beside the conversation, after the App's (behind it for a background open), and the system browser where no tab
 * has room.
 */
export function openOutsideApp(conversationId: string, url: string, background: boolean, afterTabId: string | undefined): void {
  const store = useBrowserTabsStore.getState();
  const app = installedAppFor(url);
  if (app && browserTabsListInShell()) {
    // The page asked for it (byPage): a tab already on that address loads it again, as a browser's new tab would.
    store.openUrl(conversationId, url, { app, byPage: true });
    trackWebPreviewOpened("page_link", "beside");
    return;
  }
  if (store.openUrlInTab(conversationId, url, { background, afterTabId })) {
    trackWebPreviewOpened("page_link", background ? "background" : "beside");
    return;
  }
  openWebPreviewInNewTab(url);
}

/**
 * A tab's page asked for a new tab or window (the shell's `open-tab`, through openObject; the page opener hands it
 * here, where the browser on screen is known: `owner`). An App in the main area (a rail-owned browser): its rules
 * (railAppTabs openRailAppRequest). A link out of a Raft App's tab (`leavesApp`): openOutsideApp. Else a new tab after the
 * one that asked (behind it for `background`); at the cap the tab that asked takes it instead (as a page opened beside
 * does). False where nothing opened.
 */
function openRequestedPage(ref: PageObjectRef, opts: OpenOptions): boolean {
  const url = ref.url;
  if (owner === null || !url) return false;
  const opener: string | undefined = opts.openerTab ?? undefined;
  const background = opts.background === true;
  // By where the page shows, not by its browser alone (pageViewPlace): an App's page is the same browser in the main
  // area and in its tab.
  const rule = pageRequestRule(owner);
  if (rule.rule === "railApp") {
    openRailAppRequest(owner, url, { background, opener: opener ?? null, leavesApp: opts.leavesApp === true });
    return true;
  }
  if (rule.rule === "workspaceTab") return openFromPageTab(owner, url, rule.tabId, opts);
  if (opts.leavesApp === true) {
    openOutsideApp(owner, url, background, opener);
    return true;
  }
  const store = useBrowserTabsStore.getState();
  if (store.openUrlInTab(owner, url, { background, afterTabId: opener })) {
    trackWebPreviewOpened("page_link", background ? "background" : "beside");
    return true;
  }
  if (background || !opener) return false;
  store.navigate(owner, opener, url);
  return true;
}

/** Set while openFromPageTab hands a request back to openObject: what comes back here was taken by nothing else. */
let reopening = false;

/**
 * A new tab or window an App tab's or a web page tab's page asked for (workspace tabs; Kirby 4459a355): an App's own
 * window on its own origin loads in the App's one tab (as in the main area); anything else is a new workspace tab
 * after the tab that asked (`tabId`), through openObject, whose shell places it. A link out of the App goes there
 * too, a web tab after the App's, which stays. Never a second tab in the page's browser: what no one else takes
 * (no shell yet, or the tab is gone) leaves for the system browser.
 */
function openFromPageTab(browserOwner: string, url: string, tabId: string | null, opts: OpenOptions): boolean {
  const background = opts.background === true;
  const leavesApp = opts.leavesApp === true;
  const opener = opts.openerTab ?? null;
  if (isRailBrowserOwner(browserOwner) && !leavesApp && opener && !background) {
    useBrowserTabsStore.getState().navigate(browserOwner, opener, url);
    return true;
  }
  if (tabId !== null && !reopening) {
    reopening = true;
    try {
      // Already decided in Raft (a link out of the App): laid out, never decided again.
      if (openObject({ kind: "page", url }, { from: "page", pageAction: "link", openerTab: asTabId(tabId), background, leavesApp, ...(opts.inRaft ? { inRaft: opts.inRaft } : null) })) return true;
    } finally {
      reopening = false;
    }
  }
  openWebPreviewInNewTab(url);
  return true;
}

registerPageRequestOpener(openRequestedPage);

function connect(next: DesktopWebPreviewTabsBridge): void {
  if (bridge === next) return;
  disconnect();
  bridge = next;
  unsubscribeState = next.onState((state) => {
    if (owner !== null && state && typeof state.tabId === "string") useBrowserTabsStore.getState().applyState(owner, state);
  });
  unsubscribeFound = next.onFound?.((found) => {
    if (owner === null || !found || typeof found.tabId !== "string" || typeof found.matches !== "number" || typeof found.active !== "number") return;
    // An answer for a search already ended or replaced by another tab's is nobody's.
    if (searching?.tabId === found.tabId) useBrowserTabsStore.getState().applyFound(owner, found.tabId, found.matches, found.active);
  }) ?? null;
  // What a tab's page asks the browser for (the link router's outcome, from the shell): a browser key's command, carried
  // out here; a new tab or window, opened through openObject (`from: "page"`, the page opener: openRequestedPage).
  unsubscribeRequest = next.onRequest?.((request) => {
    if (request?.type === "workspace-tab") {
      // A tab key pressed in a page whose tab is a workspace tab (a page tab's own browser, an App tab's): the
      // workspace's tabs carry it out (workspaceTabKeys), whoever's browser is presented here, if any.
      runWorkspaceTabKey(request);
      return;
    }
    if (owner === null || !request) return;
    if (request.type === "command") {
      // A browser key pressed in a tab's page: the shell decided which command it is, the tab list carries it out.
      // An App in the main area has no strip (railAppTabs), nor has a web page tab's own browser (its tab is the
      // shell's): their keys do nothing here.
      if (!isRailBrowserOwner(owner) && !isPageTabOwner(owner) && typeof request.tabId === "string") useBrowserTabsStore.getState().runCommand(owner, request);
      return;
    }
    if (request.type !== "open-tab" || typeof request.url !== "string") return;
    openObject({ kind: "page", url: request.url }, {
      from: "page",
      pageAction: "link",
      // An older shell's request that doesn't say which tab asked: none.
      openerTab: typeof request.openerTabId === "string" ? openerTabOf(request.openerTabId) : null,
      background: request.background === true,
      leavesApp: request.outsideApp === true,
    });
  }) ?? null;
  unsubscribeStore = useBrowserTabsStore.subscribe(reconcile);
  unsubscribeServer = useServerStore.subscribe(reconcile);
}

function disconnect(): void {
  if (bridge?.list && (browserTabsListInShell() || presented !== null)) {
    if (presented !== null) bridge.list.present(null, false, presentOptions(bridge));
  } else if (bridge && owner !== null) bridge.closeAll();
  presented = null;
  unsubscribeState?.();
  unsubscribeRequest?.();
  unsubscribeStore?.();
  unsubscribeServer?.();
  unsubscribeFound?.();
  unsubscribeFound = null;
  // No marks left in a page whose find field is gone.
  if (searching) bridge?.stopFind?.(searching.tabId, false);
  searching = null;
  unsubscribeState = null;
  unsubscribeRequest = null;
  unsubscribeStore = null;
  unsubscribeServer = null;
  bridge = null;
  owner = null;
  shown = null;
  live.clear();
}

/**
 * A channel panel that hosts the side window is mounted for `conversationId`:
 * its browser's views may exist. Returns the detach, which destroys them when
 * it was the last mount (the window left the conversation).
 */
export function attachBrowserViews(tabs: DesktopWebPreviewTabsBridge, conversationId: string): () => void {
  connect(tabs);
  attached.set(conversationId, (attached.get(conversationId) ?? 0) + 1);
  reconcile();
  return () => {
    const count = (attached.get(conversationId) ?? 1) - 1;
    if (count > 0) attached.set(conversationId, count);
    else attached.delete(conversationId);
    reconcile();
    if (attached.size === 0) disconnect();
  };
}

/** Whether the shell has find in page (its three calls come together); one that predates it gets no find field. */
export function hasBrowserFind(tabs: DesktopWebPreviewTabsBridge): boolean {
  return typeof tabs.find === "function" && typeof tabs.stopFind === "function" && typeof tabs.onFound === "function";
}

/**
 * Closes the conversation's find field (its Close, or Escape in it): the search ends, its marks go, and the page it
 * searched takes the keyboard back.
 */
export function closeBrowserFind(conversationId: string): void {
  const find = useBrowserTabsStore.getState().find[conversationId];
  if (!find) return;
  if (conversationId === owner) {
    bridge?.stopFind?.(find.tabId, true);
    if (searching?.tabId === find.tabId) searching = null;
  }
  useBrowserTabsStore.getState().closeFind(conversationId);
}

/**
 * The browser's panel for `conversationId` is on screen (its placeholder mounted), or no longer. Each panel says both,
 * once each (DesktopBrowserView's effect); the panel that said so last shows.
 */
export function setBrowserShowing(conversationId: string, on: boolean): void {
  if (on) showers.push(conversationId);
  else {
    const at = showers.lastIndexOf(conversationId);
    if (at === -1) return;
    showers.splice(at, 1);
  }
  showing = showers.at(-1) ?? null;
  reconcile();
}

/**
 * Whose browser's page the window shows now (its owner: a conversation, or the rail for an App in the main area), or
 * null: none is presented, or its panel is not on screen. A page that asks something of the window (a sign-in) can
 * only be one that shows (apps/desktop webPreviewRaftSignIn.ts), so this is whose page asked.
 */
export function shownBrowserOwner(): string | null {
  return owner !== null && showing === owner ? owner : null;
}
