import { Globe } from "lucide-react";

import { RailAppIcon } from "../../components/layout/RailAppPlace";
import { registerTabModule } from "../../workspace/tabModule";
import type { TabAvailability, TabBackground, TabLabel, TabState } from "../../workspace/tabModule";
import { PageAppGoneView, PageTabContent, PageTabProvider, PageTabToolRow } from "./PageTabParts";
import { pageAvailability, pageBackground, pageLabel } from "./pageTabAdapter";
import { useBrowserTabsStore } from "./browserTabsStore";
import { BrowserTabIcon } from "./BrowserTabIcon";
import { webPreviewUrl } from "./webPreviewAddress";
import { pageTabKeyOf, pageTabsInBrowser, placePageOpen, usePageTab } from "./pageTabState";
import { followInstalledAppsOnWeb } from "./installedApps";
import { desktopWebPreviewView } from "./useWebPreview";

/**
 * The page module (an App or a web page) registered with the workspace tabs shell (workspace/tabModule.ts; design
 * 第 9.1 版 / artifact v16 + 工具行 = 今天的标题栏, Kirby b350fffb + Kirby #proj-workspace:#478 msg 4459a355). Its
 * answers are pageTabAdapter's, drawn by PageTabParts with today's pieces; what one tab's parts share is pageTabState.
 * Registering changes nothing until the shell reads the registry, and nothing with workspace_tabs_v0 off.
 *
 * (1) label: an App by its registered name and icon, a web page by its address (a globe); (2) row: today's head of
 * the surface, every page tab has one (the App in the main area is not a tab: placeOpen `main`, its own page, no
 * row); (3) no objectMenu: the row draws the page's ⋯ at its end (PageActionsMenu, #proj-workspace:#485); (4) nothing counts as new; (5) an App gone from
 * here: its content cleared, the gone line and Close tab; (6) placeOpen: pageTabAdapter pagePlacement (in a browser,
 * never a tab: #proj-workspace:#499), and in a browser no page tab kept from before comes back (`restores`); (7) fixed,
 * kept loaded while its first open is on the way; (8) the find row's Escape (the page keeps its own); (9) the web
 * page's width gives way on a phone.
 */

function usePageTabLabel(tab: TabState<"page">): TabLabel {
  const page = usePageTab();
  const front = useBrowserTabsStore((s) => {
    if (!page.owner) return null;
    const browser = s.browsers[page.owner];
    return browser?.tabs.find((each) => each.id === browser.activeId) ?? null;
  });
  const url = front?.url ?? front?.askedUrl ?? page.url ?? tab.ref.url ?? "";
  const label = pageLabel({
    identity: page.identity,
    surface: page.surface,
    app: page.app ? { name: page.app.name, iconUrl: page.app.iconUrl, homepageUrl: page.app.homepageUrl } : null,
    url,
    pageTitle: front?.title ?? null,
    // A Sign in with Raft its page started unseen, held by the shell until the tab shows (#16962): the key mark.
    signInWaiting: front?.signInHeld === true,
    firstLoadBusy: false,
    cantOpen: null,
  });
  if (label.source === "app" && page.app) return { source: "app", icon: <RailAppIcon app={page.app} logo />, title: label.title, waitingSignIn: label.waitingSignIn };
  // The page's own icon where Raft Desktop fetched one (BrowserTabIcon, as the conversation's strip), else the globe.
  const icon = front ? <BrowserTabIcon url={front.url} favicon={front.favicon} /> : <Globe size={16} aria-hidden />;
  if (label.source === "app") return { source: "site", icon, title: webPreviewUrl(url)?.host || url };
  return { source: "site", icon, title: label.title, pageTitle: label.pageTitle ?? undefined, insecure: label.insecure };
}

// A read of the places only drops an App no longer usable here, never says why (uninstalled, paused, access
// revoked): one gone state, the same for all of them.
const APP_GONE = { kind: "appGone", reason: "uninstalled" } as const;

function usePageTabAvailability(): TabAvailability {
  const page = usePageTab();
  const availability = pageAvailability({ cantOpen: page.appGone ? APP_GONE : null });
  if (availability.state === "ready") return { state: "ready" };
  return { state: "actionable", view: PageAppGoneView, clear: availability.clear };
}

/**
 * (7) Fixed. On the web a page is a frame in the frame layer, kept loaded during its first load (until it loads or
 * gives up: useFirstLoadBusy, the same state that sets its layer entry busy). On Raft Desktop a page is a native view:
 * the desktop browser keeps it (a Sign in with Raft held while its tab is hidden, #16962, included), it never enters
 * the layer, and it states no keepLoaded.
 */
function usePageTabBackground(): TabBackground {
  const page = usePageTab();
  const background = pageBackground({ view: page.view, firstLoadBusy: page.frameBusy, cantOpen: page.appGone ? APP_GONE : null });
  return background.keepLoaded === undefined ? { layer: "fixed" } : { layer: "fixed", keepLoaded: background.keepLoaded };
}

registerTabModule("page", {
  key: pageTabKeyOf,
  useLabel: usePageTabLabel,
  ToolRow: PageTabToolRow,
  useAvailability: usePageTabAvailability,
  placeOpen: placePageOpen,
  // A page tab kept from before in a browser (opened there before #499) is dropped quietly when the tabs are read back.
  restores: () => !pageTabsInBrowser(),
  useBackground: usePageTabBackground,
  Provider: PageTabProvider,
  Content: PageTabContent,
});

// In a browser an installed App's link opens in a new browser tab, not as a web page tab (placeOpen `elsewhere`):
// that needs the installed Apps' origins, which only Raft Desktop's WebLinkRouter reads otherwise.
if (!desktopWebPreviewView()) followInstalledAppsOnWeb();
