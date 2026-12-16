import type { DesktopWebPreviewTabRequest } from "@botiverse/raft-shared";

import { trackWebPreviewOpened } from "../../analytics/webPreview";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { useBrowserTabsStore } from "./browserTabsStore";
import { installedAppFor } from "./installedApps";
import { webPreviewUrl } from "./webPreviewAddress";
import { openWebPreviewInNewTab } from "./webPreviewStore";

/**
 * An App opened from the rail into the main area (task #415 step 3): Raft Desktop's built-in browser in a
 * rail-owned browser (railBrowserOwner), attached to no conversation, the App's page alone with no Raft head over it
 * (raft-design navigation.md, "The person's places"). Only on a shell whose tab list keeps rail-owned browsers
 * (`list.railTabs`); an older one opens the App beside a conversation (step 2), and the web in a new browser tab.
 */
export function railAppsOpenInMain(): boolean {
  return getDesktopBridge()?.webPreview?.tabs?.list?.railTabs === true;
}

/**
 * Opens the App whose origin `url` is on in the main area, on `url` (openRailAppAt), where it is one of this server's
 * places (the App page sets it while it shows); false where none is.
 */
let openAppPage: ((url: string) => boolean) | null = null;

export function setRailAppPageOpener(open: ((url: string) => boolean) | null): () => void {
  openAppPage = open;
  return () => {
    if (openAppPage === open) openAppPage = null;
  };
}

/**
 * Per rail-owned browser with no page yet: the address its App's page opens on next (a deep link), not its homepage,
 * and whether a page asked for it (`byPage`: openRailAppAt).
 */
const startAt = new Map<string, { url: string; byPage: boolean }>();

/**
 * Sends the App's page (the rail-owned browser `owner`) to `url`, one of the App's own pages (a link to it): where it
 * has a page, its tab goes there (a navigation within the App's origin, which keeps the tab the App's); where this
 * page knows of none yet, its page opens there, when it next shows (railAppStart), as a link's open (`explicit`): the
 * shell may keep its browser still (a list not mirrored here yet), and it goes there too. Already on that address,
 * it loads nothing from Raft's own UI (#proj-workspace:#513); `byPage` (another App's page asked for it: a link or
 * window out of it) loads it again, as a browser's new tab would (#proj-workspace:#518).
 */
export function openRailAppAt(owner: string, url: string, { byPage = false }: { byPage?: boolean } = {}): void {
  const tab = railAppFrontTab(owner);
  if (tab) {
    startAt.delete(owner);
    const asked = webPreviewUrl(url)?.href ?? url;
    if (!byPage && (tab.url === asked || tab.askedUrl === asked)) return;
    useBrowserTabsStore.getState().navigate(owner, tab.id, url);
  } else {
    startAt.set(owner, { url, byPage });
  }
}

/** The App's page left the main area without opening (its RailAppPage gone): a deep link it kept is not for later. */
export function forgetRailAppStart(owner: string): void {
  startAt.delete(owner);
}

/**
 * Where the App's page opens as it comes to the main area: the deep link it was sent to (openRailAppAt), once, where
 * that is on the App's own origin (`appOrigin`), an `explicit` open (the link's address, even where its browser is
 * still on another page), `byPage` where another App's page asked for it (loaded again where it is on it already);
 * else its homepage, which an App's browser already there doesn't load (its rail icon: where the person left it).
 */
export function railAppStart(owner: string, homepageUrl: string, appOrigin: string): { url: string; explicit: boolean; byPage?: true } {
  const start = startAt.get(owner);
  startAt.delete(owner);
  const home = { url: homepageUrl, explicit: false };
  if (!start) return home;
  try {
    return new URL(start.url).origin === appOrigin ? { url: start.url, explicit: true, ...(start.byPage ? { byPage: true as const } : null) } : home;
  } catch {
    return home;
  }
}

/**
 * What a rail-owned App's page asks of the browser (the shell's request, browserViews). It has no tab strip, no
 * address row and no find row, so a browser key pressed in it (close or new tab, the next tab, find) does nothing.
 * A link out of the App (`outsideApp`: the outbound rule, apps/desktop appTabLeaves) never takes the App's page: a
 * link to another installed App with a page opens that App's page in the main area. Any other site was decided first
 * by the one link decision (pageLinkOpener, How web links open; #proj-workspace:#506): with workspace tabs, in Raft is
 * a tab in front and never gets here; without them, in Raft has no conversation beside the App to open it beside, so
 * it goes to the system browser (a layout fallback, raft-design navigation.md desktop rule 5). The link's own page, not only that App: its page goes there,
 * or opens there where it had none (openRailAppAt). A window of the App's own page (a link to open in a new
 * tab, on its own origin) loads in the App's page, its only tab.
 */
export function handleRailBrowserRequest(owner: string, request: DesktopWebPreviewTabRequest): void {
  if (request.type !== "open-tab" || typeof request.url !== "string") return;
  openRailAppRequest(owner, request.url, {
    background: request.background === true,
    opener: typeof request.openerTabId === "string" ? request.openerTabId : null,
    leavesApp: request.outsideApp === true,
  });
}

/**
 * handleRailBrowserRequest's open, by its parts (the page opener's, through openObject: browserViews). `opener`: the
 * tab that asked, null where the request didn't say; `leavesApp`: the shell's `outsideApp`.
 */
export function openRailAppRequest(owner: string, url: string, { background, opener, leavesApp }: { background: boolean; opener: string | null; leavesApp: boolean }): void {
  if (leavesApp) {
    const app = installedAppFor(url);
    if (app && openAppPage?.(url)) {
      // Another installed App's page, opened in the main area from a rail App's page.
      trackWebPreviewOpened("page_link", "main");
      return;
    }
    openWebPreviewInNewTab(url);
    return;
  }
  if (opener && !background) useBrowserTabsStore.getState().navigate(owner, opener, url);
  else openWebPreviewInNewTab(url);
}

/** The tab in front of the App's rail-owned browser, or null: the App has no page yet (never opened, or closed). */
export function railAppFrontTab(owner: string): { id: string; url: string | null; askedUrl: string | null } | null {
  const browser = useBrowserTabsStore.getState().browsers[owner];
  return browser?.tabs.find((tab) => tab.id === browser.activeId) ?? null;
}

/** Reloads the App's page (its rail item's Reload); nothing where it has none. */
export function reloadRailApp(owner: string): void {
  const tab = railAppFrontTab(owner);
  if (tab) getDesktopBridge()?.webPreview?.tabs?.reload(tab.id);
}

/**
 * The address the App's Copy link gives: the page it is on in the main area where that is still on the App's own
 * origin, else its homepage (a page elsewhere, such as a sign-in on the way, is not the App's link).
 */
export function railAppLink(owner: string | null, homepageUrl: string): string {
  const url = owner ? railAppFrontTab(owner)?.url : null;
  if (!url) return homepageUrl;
  try {
    return new URL(url).origin === new URL(homepageUrl).origin ? url : homepageUrl;
  } catch {
    return homepageUrl;
  }
}

/**
 * The host the App's page is on when that is off the App's own origin (`appOrigin`), or null: on the App's origin,
 * with no address yet, or one that isn't a URL. The tab's address follows its page (each navigation it reports,
 * redirects included) and, before the first report, what was asked; WHATWG's host is punycode for an IDN.
 */
export function railAppOffOriginHost(tab: { url: string | null; askedUrl: string | null } | undefined, appOrigin: string): string | null {
  const address = tab?.url ?? tab?.askedUrl ?? null;
  if (!address) return null;
  try {
    const url = new URL(address);
    return url.origin === appOrigin ? null : url.host;
  } catch {
    return null;
  }
}

/**
 * Sends the App's page back to its homepage (Back to <App>, and its rail item clicked again while its page shows
 * off the App's origin): a `navigate` of its tab, which keeps the tab the App's (same origin). False where it was
 * on the App's origin, or has no page: nothing to do.
 */
export function returnRailAppHome(owner: string, homepageUrl: string): boolean {
  let appOrigin: string;
  try {
    appOrigin = new URL(homepageUrl).origin;
  } catch {
    return false;
  }
  const browser = useBrowserTabsStore.getState().browsers[owner];
  const tab = browser?.tabs.find((each) => each.id === browser.activeId);
  if (!tab || railAppOffOriginHost(tab, appOrigin) === null) return false;
  useBrowserTabsStore.getState().navigate(owner, tab.id, homepageUrl);
  return true;
}
