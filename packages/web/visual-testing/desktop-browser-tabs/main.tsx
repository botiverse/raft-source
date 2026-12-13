import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import type { DesktopWebPreviewTabList, DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";
import { PanelHeadChromeContext } from "../../src/components/layout/panelHeadChrome";
import type { PanelHeadChrome } from "../../src/components/layout/panelHeadChrome";
import { BrowserPanel } from "../../src/features/webPreview/BrowserPanel";
import { mirrorBrowserTabsList, useBrowserTabsStore } from "../../src/features/webPreview/browserTabsStore";
import { useInstalledAppsStore } from "../../src/features/webPreview/installedApps";
import { useSignedInNoticeStore } from "../../src/features/desktopBrowserSignIn/signedInNoticeStore";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// Raft Desktop's built-in browser panel head with pinned tabs (#proj-workspace:#297), drawn with the real
// BrowserPanel over a shell that only answers with a fixed tab list, for local screenshots
// (desktop-browser-tabs.shot.mjs): ?mode=light|dark&width=<panel px>&pinned=<n>&own=<n>&front=<tab id>&grip=0|1&site=0|1&icons=0|1&favicon=0|1&signedIn=0|1&lang=<locale>.
// signedIn=1 (#proj-workspace:#496): the front tab's page was just signed in with Raft without asking, so its
// address row shows SignedInWithRaftNotice (take the shot within its five seconds).
// Tabs are p1… (pinned) and t1… (the conversation's own). `own=0` is a conversation with no tabs of its own.
// icons=1 (#proj-workspace:#420): the tabs' icons: the pages are an installed App with a registered icon, a site, a
// site without a favicon, a local page, a new tab and a second App whose icon is a dark logo on a transparent
// background; both Apps are installed on this Server. favicon=1: the shell reports the site's favicon (a PNG data
// URL, as Raft Desktop sends it), on every tab of that site.
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";
const width = Number(params.get("width")) || 720;
const pinnedCount = Number(params.get("pinned") ?? 2);
const ownCount = Number(params.get("own") ?? 3);
const front = params.get("front") ?? "t1";
const withGrip = params.get("grip") !== "0";
// site=1: every tab reports its site, so the address row shows the site settings button before the address.
const withSite = params.get("site") === "1";
const withIcons = params.get("icons") === "1";
const withFavicon = params.get("favicon") === "1";
const withSignedIn = params.get("signedIn") === "1";

const PAGES = [
  ["https://mail.example.com/inbox", "Inbox (3) - Mail"],
  ["http://localhost:5173/", "Vite dev server"],
  ["https://docs.example.com/guide/getting-started", "Getting started - Docs"],
  ["https://github.com/botiverse/raft-ui/pulls", "Pull requests - botiverse/raft-ui"],
  ["https://news.example.org/today", "Today's headlines"],
  ["https://status.example.net/", "All systems operational"],
  ["https://calendar.example.com/week", "Week - Calendar"],
  ["https://en.wikipedia.org/wiki/Otter", "Otter - Wikipedia"],
] as const;
const VAULT = "https://vault.example.com";
// A stand-in for an App's registered icon (Raft serves the real one): full-bleed, the tab rounds it.
const VAULT_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#3b2a8c"/><circle cx="16" cy="13" r="5" fill="#f5c84c"/><rect x="14" y="16" width="4" height="9" rx="1" fill="#f5c84c"/></svg>')}`;
const INK = "https://ink.example.com";
// An App icon that is a dark logo on a transparent background (the hard case in dark mode).
const INK_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M16 3c5 7 9 12 9 17a9 9 0 0 1-18 0c0-5 4-10 9-17z" fill="#16161a"/></svg>')}`;
const ICON_PAGES = [
  [`${VAULT}/notes`, "Vault"],
  ["https://video.example.com/watch?v=1", "Video - Site with a favicon"],
  ["https://plain.example.org/", "A site without a favicon"],
  ["http://localhost:5173/", "Vite dev server"],
  [null, null],
  [`${INK}/docs`, "Ink"],
] as const;
// A stand-in for a site's favicon as the shell sends it: 32px PNG.
const SITE_FAVICON = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAaklEQVR42mNgGIzgRZTNf1rgAbOYKIfQy3KcjhhQB9DbcgxHjDpgyDgABAbcATAw4A6ghkOo4gBKHEJVB5DjCKo7gFSH0MwBxDpk+DpgZCbCkVcQjczKaLQ9MHwdMNovGBRds0HROR0IAAABI/nxc/S3PgAAAABJRU5ErkJggg==";
const pages: readonly (readonly [string | null, string | null])[] = withIcons ? ICON_PAGES : PAGES;
const tab = (id: string, index: number) => ({ id, url: pages[index % pages.length]![0], title: pages[index % pages.length]![1] ?? "", loading: false });
const pinned = Array.from({ length: pinnedCount }, (_, index) => tab(`p${index + 1}`, index));
const own = Array.from({ length: ownCount }, (_, index) => tab(`t${index + 1}`, withIcons ? index : pinnedCount + index));
const frontPinned = pinned.some((each) => each.id === front);
const list: DesktopWebPreviewTabList = {
  revision: 1,
  browsers: own.length > 0 ? [{ owner: "c1", tabs: own, activeId: own.find((each) => each.id === front)?.id ?? own[0]!.id, ...(frontPinned ? { pinnedFront: true } : null) }] : [],
  ...(pinned.length > 0 ? { pinned: { tabs: pinned, activeId: frontPinned ? front : pinned[0]!.id, open: true } } : null),
};

const nothing = () => {};
const bridge: DesktopWebPreviewTabsBridge = {
  open: nothing, activate: nothing, close: nothing, closeAll: nothing, back: nothing, forward: nothing, reload: nothing, setBounds: nothing,
  setVisible: async () => null,
  onState: () => nothing,
  setSitePermission: nothing,
  list: { get: async () => list, dispatch: async () => list, present: nothing, onChange: () => nothing, pins: true },
};
mirrorBrowserTabsList(bridge.list!, "fixture-user");
if (withIcons) useInstalledAppsStore.setState({ serverId: "fixture", origins: [INK, VAULT], icons: { [INK]: INK_ICON, [VAULT]: VAULT_ICON } });
// What the shell reports of the site's page: its favicon (its views are not attached here, so applied directly).
if (withFavicon) {
  const timer = setInterval(() => {
    if (!useBrowserTabsStore.getState().browsers.c1) return;
    for (const each of [...pinned, ...own]) {
      if (each.url !== ICON_PAGES[1][0]) continue;
      useBrowserTabsStore.getState().applyState("c1", { tabId: each.id, url: each.url, title: each.title ?? "", loading: false, canGoBack: false, canGoForward: false, favicon: SITE_FAVICON });
    }
    clearInterval(timer);
  }, 100);
}
// What the shell reports of each tab's site (its views are not attached here, so the report is applied directly).
if (withSite) {
  const timer = setInterval(() => {
    if (!useBrowserTabsStore.getState().browsers.c1) return;
    for (const each of own) {
      if (each.url) useBrowserTabsStore.getState().applyState("c1", { tabId: each.id, url: each.url, title: each.title, loading: false, canGoBack: false, canGoForward: false, site: { origin: new URL(each.url).origin, microphone: "ask", camera: "ask" } });
    }
    clearInterval(timer);
  }, 100);
}

if (withSignedIn) useSignedInNoticeStore.getState().show(front, "Vault");

// The head as a side section's: the grip that moves the panel, its bar drawn as under the pointer.
const chrome: PanelHeadChrome = {
  props: { className: "group/head relative" },
  grip: (
    <div
      data-side-grip=""
      data-testid="fixture-grip"
      className="absolute top-1.5 left-1/2 z-float h-6 w-24 -translate-x-1/2 cursor-grab before:pointer-events-none before:absolute before:top-[2px] before:left-1/2 before:h-1 before:w-14 before:-translate-x-1/2 before:rounded-full before:bg-line-seam before:content-['']"
    />
  ),
  tabs: null,
  headOnly: false,
};

const render = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VisualTestingRoot mode={mode}>
      <div className="flex h-screen bg-layer-sidebar p-4">
        <div className="h-[220px] overflow-hidden rounded-card border border-line-seam bg-layer-canvas" style={{ width }} data-testid="fixture-panel">
          <PanelHeadChromeContext.Provider value={withGrip ? chrome : null}>
            <BrowserPanel bridge={bridge} conversationId="c1" covering={false} artifactBehind={false} />
          </PanelHeadChromeContext.Provider>
        </div>
      </div>
    </VisualTestingRoot>
  </StrictMode>,
);
const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(render);
else render();
