import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useIntl } from "react-intl";
import { Blocks } from "lucide-react";
import { Button, EmptyState, EmptyStateActions, EmptyStateContent, EmptyStateIcon, EmptyStateTitle, PanelActions, PanelHeader, PanelHeaderContent } from "@botiverse/raft-ui";
import type { DesktopWebPreviewBridge, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";
import { isPageTabOwner } from "@botiverse/raft-shared";

import { useHeadWidth } from "../../components/layout/appPanelHead";
import { usePaneFrame } from "../../components/layout/paneFocus";
import { useServerStore } from "../../store/serverStore";
import { openObject } from "../../workspace/openObject";
import type { TabId } from "../../workspace/tabId";
import type { TabActionableProps, TabContentProps, TabLayout, TabProviderProps, TabToolRowProps } from "../../workspace/tabModule";
import { BrowserTabNotices } from "./BrowserTabNotices";
import { BrowserTabPage } from "./BrowserTabPage";
import { BrowserToolRow } from "./BrowserToolRow";
import { useBrowserTabsStore } from "./browserTabsStore";
import type { BrowserTab } from "./browserTabsStore";
import { attachBrowserViews, closeBrowserFind } from "./browserViews";
import { DesktopWebPreviewAddressBar } from "./DesktopWebPreviewHead";
import { isExplicitPageOpen, PageTabContext, takeExplicitPageOpen, usePageTab, usePageTabValue } from "./pageTabState";
import type { PageTabValue } from "./pageTabState";
import { useAddressParts } from "./useAddressParts";
import { useBrowserFindKeys } from "./useBrowserFindKeys";
import { usePageViewShowsIn } from "./usePageViewPlace";
import { desktopBrowserTabs, desktopWebPreviewView, useBrowserTabsList, useDesktopWebPreviewState } from "./useWebPreview";
import { WebPreviewHeadActions, WebPreviewHeadAddress } from "./WebPreviewHead";
import { useWebPreviewOpenLabel } from "./useWebPreviewOpenLabel";
import { PageActionsMenu } from "./PageActionsMenu";
import type { PageActions } from "./PageActionsMenu";
import { useIsRaftAppPage } from "./installedApps";
import { openerTabOf } from "./pageOpener";
import { WebPreviewPageBody } from "./WebPreviewPageBody";
import { webPreviewUrl } from "./webPreviewAddress";
import { canShowWebPreview } from "./webPreviewStore";
import { onExternalLeave } from "../../utils/externalLeave";

/*
 * The page module's parts (pageTabModule.tsx registers them; design 第 9.1 版 / artifact v16 + 工具行 = 今天的标题栏,
 * Kirby b350fffb + Kirby 4459a355): each is today's, reused as it is, for the tab's page.
 *
 * - Raft Desktop (view `browser`): row BrowserToolRow (address row, find row); body BrowserTabNotices and
 *   BrowserTabPage (the native view), with BrowserPanel's find keys and pane frame. An App tab is the App's
 *   rail-owned browser, the same as the App in the main area: its view shows in the one place that showed it last
 *   (pageViewPlace).
 * - The web (view `frame`): row WebPreviewPanel's head (address, Open in new tab, width, Refresh with their
 *   step-outs); body WebPreviewPageBody (the frame and its foot line, or the Not secure state).
 * - An older Raft Desktop with one native view (view `nativeView`): row DesktopWebPreviewAddressBar; body
 *   WebPreviewPageBody over that view.
 *
 * Every row ends with the page's ⋯ (PageActionsMenu: Copy link, Open in browser, Reload, Mute), where every other tab
 * keeps its object's actions (#proj-workspace:#485); the tab's menu has only the shell's items.
 */

/**
 * Holds the tab's shared value (pageTabState) for every part of the tab, for the tab's life. A web page tab's own
 * browser closes with the tab (its page stops, sound and all). An App's browser is the App's, shared with the App in
 * the main area: it stays when its tab closes, and closes when the App is gone from here, as the main area's does.
 */
export function PageTabProvider({ tab, children }: TabProviderProps<"page">) {
  const value = usePageTabValue(tab);
  const { owner, appGone } = value;
  useEffect(() => {
    if (!isPageTabOwner(owner)) return;
    return () => useBrowserTabsStore.getState().close(owner);
  }, [owner]);
  useEffect(() => {
    if (!appGone || !owner) return;
    useBrowserTabsStore.getState().close(owner);
  }, [appGone, owner]);
  return <PageTabContext.Provider value={value}>{children}</PageTabContext.Provider>;
}

/** The front tab of the page's built-in browser (view `browser`), or undefined before it has one. */
function useFrontTab(owner: string): BrowserTab | undefined {
  return useBrowserTabsStore((s) => {
    const browser = s.browsers[owner];
    return browser ? browser.tabs.find((each) => each.id === browser.activeId) ?? browser.tabs[0] : undefined;
  });
}

/** The tab's row: today's head for how it shows. */
export function PageTabToolRow({ tab }: TabToolRowProps<"page">) {
  const page = usePageTab();
  const tabs = desktopBrowserTabs();
  const native = desktopWebPreviewView();
  if (page.view === "browser" && tabs && page.owner) return <PageBrowserToolRow tabs={tabs} owner={page.owner} />;
  const nativeView = page.view === "nativeView" ? native : null;
  // As WebPreviewPanel: the native view's address bar for a page it shows, else the frame's head.
  if (nativeView && canShowWebPreview(page.url ?? "", true)) return <PageNativeToolRow native={nativeView} page={page} tabId={tab.tabId} />;
  return <PageFrameToolRow page={page} tabId={tab.tabId} covering={coversPane(tab.layout)} native={nativeView !== null} />;
}

/**
 * As the side card's `covering` (a phone, or a pane too narrow for the width toggle): the page shows at the pane's
 * width and the toggle steps out.
 */
function coversPane(layout: TabLayout): boolean {
  return layout !== "wide";
}

function PageBrowserToolRow({ tabs, owner }: { tabs: DesktopWebPreviewTabsBridge; owner: string }) {
  const front = useFrontTab(owner);
  return front ? <BrowserToolRow bridge={tabs} conversationId={owner} tab={front} trailing={<PageBrowserActions tabs={tabs} tab={front} />} /> : null;
}

/** The ⋯ of a page in the built-in browser: as the conversation's tab menu has them (BrowserTabMenuItems). */
function PageBrowserActions({ tabs, tab }: { tabs: DesktopWebPreviewTabsBridge; tab: BrowserTab }) {
  const { formatMessage } = useIntl();
  const url = tab.url ?? tab.askedUrl ?? null;
  const id = tab.id;
  const muted = tab.muted === true;
  // Not on a page of an App installed here (the one link classification's `raft-app`): that App opens in Raft, where
  // it signs the person in.
  const appPage = useIsRaftAppPage(url);
  const actions = useMemo<PageActions>(() => ({
    url,
    onOpen: appPage || !url ? null : () => openObject({ kind: "page", url }, { from: "page", openerTab: openerTabOf(id), pageAction: "openInBrowser" }),
    openLabel: formatMessage({ id: "webPreview.openInBrowser" }),
    onReload: () => tabs.reload(id),
    mute: tabs.setMuted ? { muted, onToggle: () => tabs.setMuted?.(id, !muted) } : null,
  }), [appPage, formatMessage, id, muted, tabs, url]);
  return <PageActionsMenu actions={actions} />;
}

/** Open in browser / Open in new tab of a web page tab, as WebPreviewPanel's, from this tab. */
function useOpenPageElsewhere(url: string, tabId: TabId): () => void {
  return useCallback(() => {
    openObject({ kind: "page", url }, { from: "page", openerTab: tabId, pageAction: "openInBrowser" });
  }, [tabId, url]);
}

function PageFrameToolRow({ page, tabId, covering, native }: { page: PageTabValue; tabId: TabId; covering: boolean; native: boolean }) {
  const url = page.url ?? "";
  const { host, rest } = useAddressParts(url);
  const [measure, headWidth] = useHeadWidth();
  const open = useOpenPageElsewhere(url, tabId);
  return (
    // Today's head (WebPreviewPanel's PanelHeader, "工具行 = 今天的标题栏"): a pane's head height with its seam, as
    // every other tab's row, so it lines up with the pane beside it (#triage:#779).
    <PanelHeader ref={measure} data-testid="page-tab-row">
      <PanelHeaderContent>
        <WebPreviewHeadAddress url={url} host={host} rest={rest} />
      </PanelHeaderContent>
      <PanelActions>
        <WebPreviewHeadActions
          headWidth={headWidth}
          framed={canShowWebPreview(url, native)}
          covering={covering}
          native={native}
          width={page.width}
          onOpen={open}
          onRefresh={page.reload}
          onWidth={page.setWidth}
        />
        <PageFrameActions url={url} native={native} onOpen={open} onReload={page.reload} />
      </PanelActions>
    </PanelHeader>
  );
}

/** The ⋯ of a web page in a frame (or the older native view): no tab of the browser's, so no Mute. */
function PageFrameActions({ url, native, onOpen, onReload }: { url: string; native: boolean; onOpen: () => void; onReload: () => void }) {
  const openLabel = useWebPreviewOpenLabel(native);
  const actions = useMemo<PageActions>(() => ({ url: url || null, onOpen, openLabel, onReload, mute: null }), [onOpen, onReload, openLabel, url]);
  return <PageActionsMenu actions={actions} />;
}

function PageNativeToolRow({ native, page, tabId }: { native: DesktopWebPreviewBridge; page: PageTabValue; tabId: TabId }) {
  const state = useDesktopWebPreviewState(native);
  const currentUrl = state?.url || page.url || "";
  const { host, rest } = useAddressParts(currentUrl);
  const open = useOpenPageElsewhere(currentUrl, tabId);
  const refresh = useCallback(() => native.reload(), [native]);
  return (
    <DesktopWebPreviewAddressBar
      bridge={native}
      state={state}
      url={currentUrl}
      host={host}
      rest={rest}
      onRefresh={refresh}
      onOpenInBrowser={open}
      trailing={<PageFrameActions url={currentUrl} native onOpen={open} onReload={refresh} />}
    />
  );
}

/** The tab's body: the notices and the page (Raft Desktop), or the web page's body. */
export function PageTabContent({ tab, registerEscape, focusPane }: TabContentProps<"page">) {
  const page = usePageTab();
  const tabs = desktopBrowserTabs();
  const native = desktopWebPreviewView();
  if (page.view === "browser" && tabs && page.owner) return <PageBrowserContent tabs={tabs} owner={page.owner} page={page} tab={tab} registerEscape={registerEscape} focusPane={focusPane} />;
  const url = page.url ?? "";
  return <PageFrameContent url={url} page={page} tabId={tab.tabId} native={page.view === "nativeView" ? native : null} covering={coversPane(tab.layout)} />;
}

function PageFrameContent({ url, page, tabId, native, covering }: { url: string; page: PageTabValue; tabId: TabId; native: DesktopWebPreviewBridge | null; covering: boolean }) {
  const { host } = useAddressParts(url);
  const open = useOpenPageElsewhere(url, tabId);
  return (
    <WebPreviewPageBody
      url={url}
      title={host}
      framed={canShowWebPreview(url, native !== null)}
      // At the pane's width while covering and in the native view, as beside a conversation.
      width={covering || native ? "desktop" : page.width}
      reloads={page.reloads}
      native={native}
      layer="base"
      onOpen={open}
      firstLoad={page.firstLoad}
    />
  );
}

function PageBrowserContent({ tabs, owner, page, tab, registerEscape, focusPane }: {
  tabs: DesktopWebPreviewTabsBridge;
  owner: string;
  page: PageTabValue;
  tab: TabContentProps<"page">["tab"];
  registerEscape: TabContentProps<"page">["registerEscape"];
  focusPane: TabContentProps<"page">["focusPane"];
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const app = page.identity.kind === "app" ? page.app : null;
  const appOrigin = app ? originOf(app.homepageUrl) : null;
  // The App's page opens on the ref's address where it is the App's own, else its homepage; a web page on its address.
  const startUrl = app && appOrigin ? (page.url && originOf(page.url) === appOrigin ? page.url : app.homepageUrl) : page.url;
  // One view per page: shown here while the tab shows and this is the last place that showed it (pageViewPlace).
  const shownHere = usePageViewShowsIn(owner, { at: "tab", tabId: tab.tabId }, tab.visible);
  const shown = tab.visible && shownHere;
  // Where it opens, decided once (an App known by its client id alone: once its homepage is known), and asked of the
  // browser only as the tab first shows: the window presents the browser brought to the front last (browserViews), so
  // a tab opened behind never takes it from the one on screen. `explicit`: the open it shows for was a link to that
  // address (#proj-workspace:#513; pageTabState notePageOpen), not the App opened as itself, a tab read back from
  // storage, or one that already asked for it.
  const startOf = (url: string) => ({ url, origin: appOrigin, ref: tab.ref, explicit: url === page.url && isExplicitPageOpen(tab.ref) });
  const [start, setStart] = useState(() => (startUrl && shown ? startOf(startUrl) : null));
  if (!start && startUrl && shown) setStart(startOf(startUrl));
  // The store mirrors the shell's list before the browser is asked for (this effect runs before the next).
  useBrowserTabsList(tabs);
  useEffect(() => {
    if (!start) return;
    // Where it has a page already (an App's browser outlives its tab, and is the App's in the main area too): where it
    // is, opened as the App or read back; a link to an address on the App's own origin sends it there (unless it is
    // there already: no reload). The link's open is handled: the openSeq effect below doesn't send it again.
    useBrowserTabsStore.getState().openUrl(owner, start.url, { ...(start.origin ? { app: { origin: start.origin } } : null), explicit: start.explicit });
    takeExplicitPageOpen(start.ref);
  }, [owner, start]);
  // Its views may exist only while it shows: a hidden tab's browser, last brought to the front, would otherwise stay
  // the window's presented one (browserViews wantedOwner) over a conversation's panel. The shell keeps its page (list
  // mode), so showing again doesn't reload it.
  useEffect(() => {
    if (!start || !shown) return;
    return attachBrowserViews(tabs, owner);
  }, [owner, shown, start, tabs]);
  const front = useFrontTab(owner);
  const frontId = front?.id ?? null;
  // Opened again (openSeq) by a link to an address of its own (a link to the App's page, the same web page): its tab
  // goes there. Not the App opened as itself (a New tab's App row: where the person left it), nor a link the start
  // effect above already asked for (the tab showing for the first time with it).
  const openSeq = tab.openSeq;
  const latestRef = tab.ref;
  const refUrl = latestRef.url ?? null;
  const handledSeq = useRef(openSeq);
  useEffect(() => {
    if (openSeq === handledSeq.current || !frontId) return;
    handledSeq.current = openSeq;
    // This open is handled here: the tab mounted again later is not it again (pageTabState notePageOpen).
    const explicitOpen = isExplicitPageOpen(latestRef);
    takeExplicitPageOpen(latestRef);
    if (!explicitOpen || !refUrl || (appOrigin && originOf(refUrl) !== appOrigin)) return;
    // Already on that address (or still on the load that asked for it): nothing, no reload.
    const asked = webPreviewUrl(refUrl)?.href ?? refUrl;
    const shows = useBrowserTabsStore.getState().browsers[owner]?.tabs.find((each) => each.id === frontId);
    if (shows && (shows.url === asked || shows.askedUrl === asked)) return;
    useBrowserTabsStore.getState().navigate(owner, frontId, refUrl);
  }, [appOrigin, frontId, latestRef, openSeq, owner, refUrl]);
  // The browser the window presents is the one brought to the front last (browserViews): this tab's, as it shows.
  useEffect(() => {
    if (!shown) return;
    useBrowserTabsStore.getState().toFront(owner);
  }, [owner, shown]);
  // As BrowserPanel: the pane frame for the shell's browser keys, the find keys with the keyboard in Raft's part.
  usePaneFrame(ref, "browser", owner, frontId);
  const findKeys = useBrowserFindKeys(tabs, owner, frontId, (front?.url ?? null) !== null);
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!event.defaultPrevented) findKeys(event);
  }, [findKeys]);
  // A press in the page never reaches this document (a native view): the shell reports it, and it focuses this pane.
  useEffect(() => {
    if (!shown) return;
    return onExternalLeave((leave) => {
      const element = ref.current;
      if (leave.area !== "native-browser" || leave.kind !== "press" || !element || !leave.host || !element.contains(leave.host)) return;
      focusPane();
    });
  }, [focusPane, shown]);
  // Escape closes the find row first (one layer per press); the page keeps its own Escape.
  useEffect(() => registerEscape(() => {
    if (!useBrowserTabsStore.getState().find[owner]) return false;
    closeBrowserFind(owner);
    return true;
  }), [owner, registerEscape]);
  if (!front) return null;
  return (
    <div ref={ref} className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown} data-testid="page-tab-browser">
      <BrowserTabNotices bridge={tabs} conversationId={owner} tab={front} />
      <BrowserTabPage bridge={tabs} conversationId={owner} tab={front} shown={shown} />
    </div>
  );
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * An App tab whose App is no longer usable here (uninstalled, paused, the person no longer allowed): its content
 * cleared, the line today's App place shows in the main area ("<App> isn't on <server> anymore"), and Close tab.
 */
export function PageAppGoneView({ closeTab }: TabActionableProps) {
  const { formatMessage } = useIntl();
  const page = usePageTab();
  const server = useServerStore((s) => s.current);
  const name = page.app?.name ?? "";
  return (
    <EmptyState className="flex-1" data-testid="page-tab-app-gone">
      <EmptyStateContent>
        <EmptyStateIcon><Blocks /></EmptyStateIcon>
        <EmptyStateTitle render={<h2>{formatMessage({ id: "layout.railPlaces.unavailableTitle" }, { app: name, server: server?.name ?? "" })}</h2>} />
      </EmptyStateContent>
      <EmptyStateActions>
        <Button variant="default" size="md" onClick={closeTab} data-testid="page-tab-app-gone-close">
          {formatMessage({ id: "webPreview.close" })}
        </Button>
      </EmptyStateActions>
    </EmptyState>
  );
}
