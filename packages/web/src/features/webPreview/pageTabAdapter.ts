import { pageTabOwner, railBrowserOwner } from "@botiverse/raft-shared";

import type { OpenOptions } from "../../workspace/openObject";
import type { TabPlacement } from "../../workspace/tabModule";
import { pageCantOpenActions, pageCantOpenClearsContent } from "./pageCantOpen";
import type { PageCantOpen, PageCantOpenAction } from "./pageCantOpen";
import type { PageIdentity, PageSurface } from "./pageIdentity";
import { webPreviewUrl } from "./webPreviewAddress";

/**
 * The page module's answers to the shell (workspace/tabModule.ts; design 第 9.1 版 / artifact v16, module table,
 * column "页面（App / 网页）", with Kirby b350fffb "工具行 = 今天的标题栏" and Kirby 4459a355), as pure data: no store,
 * no React (node unit tests load it). pageTabModule.ts registers them, with the parts that draw them.
 *
 * - key: pageIdentity's key, `app:<client id>` or `url:<address>` (the shell puts `page:` before it).
 * - label (useLabel): an App, its registered name and icon (never the page's favicon or title; source "app"), and
 *   a key while its Sign in with Raft waits for the tab to show (#16962); a web page, its address for SiteDomain
 *   (source "site"), "Not secure" on http, the page's own title only as a supplement. The web never shows an App.
 * - row and body (pageTabView): today's, as beside a conversation. Raft Desktop: the built-in browser's address row
 *   and page (an App tab too: b350fffb keeps today's head; an App opened from the rail into the main area is not a
 *   tab and keeps no row, as today); the web: the frame's head and the frame; an older Raft Desktop with only the
 *   one native view: its address bar and the view.
 * - the page's actions: a ⋯ at the end of its row (PageActionsMenu, #proj-workspace:#485); the tab's menu has only the shell's items.
 * - availability (useAvailability): pageCantOpen's states, each one the person can act on ("actionable"); an App
 *   uninstalled or revoked clears its content at once (`clear`).
 * - where it opens (placeOpen): see pagePlacement.
 * - background (useBackground): fixed. A web page's frame (the web) is kept loaded during its first load
 *   (pageFrames useFirstLoadBusy, which gives up after a while); a native view (Raft Desktop) isn't in the frame layer,
 *   the desktop browser keeps it, so it states no keepLoaded (tabModule.ts TabBackground).
 * - the built-in browser a tab's page lives in (pageTabBrowserOwner): an App's is the rail's, shared with the App in
 *   the main area; a web page's is its tab's own.
 */

/** The tab's label, as the shell draws it (useLabel). */
export type PageLabel =
  | { source: "app"; icon: string | null; title: string; waitingSignIn: boolean }
  | { source: "site"; icon: null; title: string; pageTitle: string | null; insecure: boolean };

/**
 * How a page tab shows, row and body, each today's (b350fffb):
 * - `browser`: Raft Desktop's built-in browser (a shell with tabs): BrowserToolRow, then BrowserTabNotices and
 *   BrowserTabPage, as BrowserPanel beside a conversation.
 * - `frame`: the web: WebPreviewPanel's head (address, Open in new tab, width, Refresh) and WebPreviewPageBody.
 * - `nativeView`: an older Raft Desktop with only the one native view: DesktopWebPreviewAddressBar and
 *   WebPreviewPageBody over that view.
 */
export type PageTabView = "browser" | "frame" | "nativeView";

/**
 * Whether the tab can show its page (useAvailability). Never "loading": a page on its way is shown loading (the
 * shell's opening state, the row's progress), and a first load that never ends gives up (useFirstLoadBusy) rather
 * than turning into "can't open"; only pageCantOpen's states do. Every one of them offers something (if only Close
 * tab), so each is "actionable"; never "unavailable", which is for an object the person may not know exists.
 */
export type PageAvailability =
  | { state: "ready" }
  | { state: "actionable"; cantOpen: PageCantOpen; actions: PageCantOpenAction[]; clear: boolean };

/**
 * Where the page lives while it isn't shown (useBackground): fixed. `keepLoaded` only for a web page's frame (it has
 * an effect only through that frame's layer entry); absent for a native view.
 */
export type PageBackground = { mode: "fixed"; keepLoaded?: boolean };

/** What the module knows about a page tab when the shell asks. */
export interface PageTabFacts {
  identity: PageIdentity;
  surface: PageSurface;
  /** An App's registration here (name, icon, homepage); null for a web page. */
  app: { name: string; iconUrl: string | null; homepageUrl: string | null } | null;
  /** Where the page is now (Raft Desktop) or was opened (the web). */
  url: string;
  /** The page's own title (a web page's supplement), or null. */
  pageTitle: string | null;
  /** An App's Sign in with Raft held until its tab shows. */
  signInWaiting: boolean;
  /** Its first load is still on the way (and hasn't given up: useFirstLoadBusy). */
  firstLoadBusy: boolean;
  /** Why it can't show its page, or null. */
  cantOpen: PageCantOpen | null;
}

function showsApp(facts: Pick<PageTabFacts, "identity" | "app" | "surface">): facts is Pick<PageTabFacts, "identity" | "surface"> & { app: NonNullable<PageTabFacts["app"]>; identity: Extract<PageIdentity, { kind: "app" }> } {
  return facts.identity.kind === "app" && facts.app !== null && facts.surface === "desktop";
}

/**
 * The tab's key (the shell puts the kind before it): one tab per App, one per web address. A ref that is neither (an
 * address no page tab shows) still gets one, by its address as given, so the shell's dedupe never merges two of them.
 */
export function pageTabKey(identity: PageIdentity | null, ref: { url?: string | null }): string {
  return identity ? identity.key : `url:${ref.url ?? ""}`;
}

/**
 * What the tab says. A web page: its host (`URL.host`, never the whole address: raft-ui's Tab takes the host and
 * draws it with SiteDomain) and its own title, both of the page shown now, not the address the tab was opened on, so
 * a page that went to another site never shows its title beside the old host (#proj-workspace:#485, Kirby #479
 * 2d95192f). raft-ui's Tab chooses what to draw from them.
 */
export function pageLabel(facts: PageTabFacts): PageLabel {
  if (showsApp(facts)) return { source: "app", icon: facts.app.iconUrl, title: facts.app.name, waitingSignIn: facts.signInWaiting };
  const url = facts.url || (facts.identity.kind === "site" ? facts.identity.url : "");
  const parsed = webPreviewUrl(url);
  return { source: "site", icon: null, title: parsed?.host || url, pageTitle: facts.pageTitle || null, insecure: parsed?.protocol === "http:" };
}

/** How the tab shows (PageTabView): Raft Desktop's built-in browser where there is one, else the frame or the old view. */
export function pageTabView({ surface, nativeView }: { surface: PageSurface; nativeView: boolean }): PageTabView {
  if (surface === "desktop") return "browser";
  return nativeView ? "nativeView" : "frame";
}

export function pageAvailability(facts: Pick<PageTabFacts, "cantOpen">): PageAvailability {
  const { cantOpen } = facts;
  if (!cantOpen) return { state: "ready" };
  return { state: "actionable", cantOpen, actions: pageCantOpenActions(cantOpen), clear: pageCantOpenClearsContent(cantOpen) };
}

export function pageBackground(facts: Pick<PageTabFacts, "firstLoadBusy" | "cantOpen"> & { view: PageTabView }): PageBackground {
  // A native view (the built-in browser, the older one view) never enters the frame layer: nothing to keep.
  if (facts.view !== "frame") return { mode: "fixed" };
  // Content that must go (uninstalled, revoked) is never kept.
  const keepLoaded = facts.cantOpen?.kind !== "appGone" && facts.firstLoadBusy;
  return { mode: "fixed", keepLoaded };
}

/**
 * The built-in browser (its owner, as browserTabsStore and the shell know it) a page tab's page lives in, Raft
 * Desktop (Kirby 4459a355):
 * - an App: the rail's, railBrowserOwner(server, client id), the same one the App in the main area uses. One App is
 *   one object with one browser view: opened in one place while it shows in the other, it is brought to the front
 *   there or moves, never shown twice (pagePlacement, and the view shows only where it was last shown).
 * - a web page: its tab's own, `page:<tab id>`, with the one browser tab in it. What its page opens in a new tab or
 *   window goes through openObject, a new workspace tab (browserViews).
 */
export function pageTabBrowserOwner(identity: PageIdentity, { serverId, tabId }: { serverId: string; tabId: string }): string {
  return identity.kind === "app" ? railBrowserOwner(serverId, identity.clientId) : pageTabOwner(tabId);
}

/**
 * Where a page opens under workspace tabs (placeOpen), when not a tab by the shell's two rules:
 * - in a browser (`browser`: no Raft Desktop built-in browser, pageTabsInBrowser): no page is ever a tab, an App's
 *   or another site's (#proj-workspace:#499; Remy c3673fa1 "外部网页链接照旧用浏览器打开", Kirby e1759e73): it opens
 *   as with workspace_tabs_v0 off (`elsewhere`, the page's legacy opener): a content link by its own `<a href>` (a new
 *   browser tab), a card's button by its card's rule. Raft's own addresses never get here (routeOpen raftOwnPageOf).
 * - an older Raft Desktop (the one native view, or tabs without rail-owned browsers; surface `web`): an App (its
 *   client id given, or an installed App's address) is never a tab there (v16, AppFather's web correction): it opens
 *   as today (`elsewhere`, the page's legacy opener).
 * - Raft Desktop: an App from the rail opens in the main area (`main`), as today with either flag on; an App opened
 *   anywhere else while its page shows in the main area goes there too (one browser view per App: 4459a355).
 * - a page's own Open in browser leaves Raft (`elsewhere`, the system browser).
 * Null: the shell's rules (a tab, one per page).
 *
 * Layout only: whether a web link opens in Raft at all (How web links open, the first-time question, the App rule)
 * is decided before this is asked, once, by openObject's link decision (pageLinkOpener, #proj-workspace:#506).
 */
export function pagePlacement(
  { app, surface, appShownInMain, browser }: { app: boolean; surface: PageSurface; appShownInMain: boolean; browser: boolean },
  opts: OpenOptions,
): TabPlacement | null {
  if (browser) return { at: "elsewhere" };
  if (opts.from === "page" && opts.pageAction === "openInBrowser") return { at: "elsewhere" };
  if (!app) return null;
  if (surface === "web") return { at: "elsewhere" };
  if (opts.from === "rail" || appShownInMain) return { at: "main" };
  return null;
}
