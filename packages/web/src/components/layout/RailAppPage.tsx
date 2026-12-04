import { useCallback, useEffect, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import { railBrowserOwner } from "@botiverse/raft-shared";
import type { DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";
import { useServerStore } from "../../store/serverStore";
import { RAIL_PLACES_FLAG_KEY, useServerFeatureFlag } from "../../store/serverFeatureFlags";
import {
  ensureFreshRailPlaces,
  railPlacesFresh,
  showUnavailableRailApp,
  usableRailAppOn,
  useRailPlaceUnavailableOn,
  useRailPlacesStore,
} from "../../store/railPlacesStore";
import { useRaftPermalinkHostnames } from "../../store/raftAppHosts";
import { useBrowserTabsStore } from "../../features/webPreview/browserTabsStore";
import { attachBrowserViews } from "../../features/webPreview/browserViews";
import { DesktopBrowserView } from "../../features/webPreview/DesktopBrowserView";
import { BrowserBlockedNotice } from "../../features/webPreview/BrowserBlockedNotice";
import { BrowserPermissionPrompt } from "../../features/webPreview/BrowserPermissionPrompt";
import { desktopBrowserTabs, useBrowserTabsList } from "../../features/webPreview/useWebPreview";
import { webPreviewTarget } from "../../features/webPreview/webPreviewStore";
import { openRailAppAt, railAppOffOriginHost, railAppStartUrl, railAppsOpenInMain, returnRailAppHome, setRailAppPageOpener } from "../../features/webPreview/railAppTabs";
import { RailAppOriginHead } from "./RailAppOriginHead";
import { PanelLoading } from "./PanelLoading";
import { railAppPagePath } from "./railPlaceActions";

/**
 * Route: /app/:clientId — an App opened from the rail into the main area (task #415 step 3; raft-design
 * navigation.md, "The person's places"). Only in Raft Desktop on a shell that keeps rail-owned browsers
 * (railAppsOpenInMain); anywhere else the address goes to the server's home, as an App's place opens beside a
 * conversation or in a new tab there. Only with the person's places on (rail_places_v0): off (or unreadable), the
 * address goes to the server's home too; while the flag loads nothing shows, so a reload keeps the App's page.
 */
export function RailAppRoute() {
  const { clientId = "" } = useParams<{ clientId: string }>();
  const server = useServerStore((s) => s.current);
  const placesFlag = useServerFeatureFlag(RAIL_PLACES_FLAG_KEY).state;
  const tabs = desktopBrowserTabs();
  if (!server || placesFlag === "loading") return null;
  if (placesFlag !== "enabled" || !tabs || !railAppsOpenInMain()) return <Navigate to={`/s/${server.slug}`} replace />;
  const id = clientId.toLowerCase();
  return <RailAppPage key={`${server.id}:${id}`} tabs={tabs} serverId={server.id} serverSlug={server.slug} clientId={id} />;
}

/**
 * The App's page fills the whole area right of the rail, with no Raft head over it: its rail item, with its icon,
 * says which App it is. The page is Raft Desktop's built-in browser in a browser the rail owns, attached to no
 * conversation (railBrowserOwner): opened with the App's mark, so its navigations to its own origin carry `Raft-Host`
 * and it signs in by itself; its links out follow the outbound rule (railAppTabs). Going elsewhere hides it, and the
 * shell keeps its page as any tab's left (coming back shows it as it was). An App that stops being usable here while
 * open shows its empty state where it was (RailPlaceUnavailable), and its page closes.
 */
function RailAppPage({ tabs, serverId, serverSlug, clientId }: {
  tabs: DesktopWebPreviewTabsBridge;
  serverId: string;
  serverSlug: string;
  clientId: string;
}) {
  const navigate = useNavigate();
  const raftHostnames = useRaftPermalinkHostnames();
  const owner = railBrowserOwner(serverId, clientId);
  const snapshot = useRailPlacesStore((s) => (s.snapshot?.serverId === serverId ? s.snapshot : null));
  const app = snapshot?.placeableApps.find((each) => each.clientId === clientId) ?? null;
  const [read, setRead] = useState(() => railPlacesFresh(serverId));
  const [name, setName] = useState<string | null>(app?.name ?? null);
  const unavailableShown = useRailPlaceUnavailableOn(serverId);
  const target = useMemo(() => (app ? webPreviewTarget(app.homepageUrl, raftHostnames) : null), [app, raftHostnames]);

  // The places are read (if not recent) before deciding the App isn't here: a page opened from its link needs them.
  useEffect(() => {
    let current = true;
    void ensureFreshRailPlaces(serverId).finally(() => {
      if (current) setRead(true);
    });
    return () => {
      current = false;
    };
  }, [serverId]);

  // The name it had, for the address of an App that was never here.
  if (app && app.name !== name) setName(app.name);

  // Gone while open (uninstalled, paused, no longer allowed: a read of the places drops it): its empty state where
  // it was (RailPlaceUnavailable), and its page closes.
  useEffect(() => useRailPlacesStore.subscribe((state, previous) => {
    const of = (snapshot: typeof state.snapshot) => (snapshot?.serverId === serverId ? snapshot.placeableApps.find((each) => each.clientId === clientId) : undefined);
    const had = of(previous.snapshot);
    if (!had || state.snapshot?.serverId !== serverId || of(state.snapshot)) return;
    useBrowserTabsStore.getState().close(owner);
    showUnavailableRailApp({ serverId, clientId, name: had.name });
  }), [clientId, owner, serverId]);

  // A link out of the App to another App with a page here opens that App's page, on the page the link is to (its tab
  // sent there, or its page opened there where it had none: railAppTabs).
  useEffect(() => setRailAppPageOpener((linked) => {
    const other = usableRailAppOn(serverId, linked);
    if (!other) return false;
    openRailAppAt(railBrowserOwner(serverId, other.clientId), linked);
    navigate(railAppPagePath(serverSlug, other.clientId));
    return true;
  }), [navigate, serverId, serverSlug]);

  // An address of an App that isn't here, and never was while this page showed: the server's Apps.
  if (read && snapshot && !app && !name) return <Navigate to={`/s/${serverSlug}/apps`} replace />;
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-layer-canvas" data-testid="rail-app-page" data-app-client-id={clientId}>
      {app && target && !unavailableShown ? <RailAppView tabs={tabs} owner={owner} homepage={target.href} origin={target.origin} title={app.name} /> : null}
    </div>
  );
}

/**
 * The App's page while it shows: each time it comes to the main area its browser opens on the App's tab (the page
 * where it was left, marked the App's), and its views may exist (browserViews); leaving hides them, and the shell
 * keeps the page. Above the page, pushing it down, as beside a conversation (BrowserPanel): the domain header while
 * the page is off the App's origin, the tab's device prompt, and what the shell refused it.
 */
function RailAppView({ tabs, owner, homepage, origin, title }: {
  tabs: DesktopWebPreviewTabsBridge;
  owner: string;
  homepage: string;
  origin: string;
  title: string;
}) {
  // The store mirrors the shell's list before the App's browser is asked for (this effect runs before the next).
  useBrowserTabsList(tabs);
  useEffect(() => {
    // On its homepage, or the page of the App a link was to (railAppStartUrl); where it has a page, where it is.
    useBrowserTabsStore.getState().openUrl(owner, railAppStartUrl(owner, homepage, origin), { app: { origin } });
    return attachBrowserViews(tabs, owner);
  }, [homepage, origin, owner, tabs]);
  const browser = useBrowserTabsStore((s) => s.browsers[owner]);
  const front = browser ? browser.tabs.find((tab) => tab.id === browser.activeId) ?? browser.tabs[0] : undefined;
  const back = useCallback(() => {
    returnRailAppHome(owner, homepage);
  }, [homepage, owner]);
  if (!front) return null;
  // Off the App's origin: the head (on top), then the device prompt and the refusal under it, then the page.
  const offOrigin = railAppOffOriginHost(front, origin) !== null ? front.url ?? front.askedUrl : null;
  return (
    <>
      {offOrigin ? <RailAppOriginHead appName={title} url={offOrigin} loading={front.loading} onBack={back} /> : null}
      {front.permissionPrompt && tabs.answerPermission ? (
        <BrowserPermissionPrompt key={front.permissionPrompt.id} bridge={tabs} tabId={front.id} prompt={front.permissionPrompt} />
      ) : null}
      {front.blocked && front.blocked.at !== front.blockedDismissedAt ? (
        <BrowserBlockedNotice key={front.blocked.at} conversationId={owner} tab={front} blocked={front.blocked} />
      ) : null}
      <div className="relative min-h-0 flex-1 overflow-hidden" data-clip-edge="cut" aria-busy={front.opening === true ? true : undefined}>
        <DesktopBrowserView bridge={tabs} conversationId={owner} tabId={front.id} title={title} />
        {front.opening === true ? <RailAppOpening key={front.id} title={title} /> : null}
      </div>
    </>
  );
}

/** A first open that ends within this shows no opening state, so a fast App doesn't flash (raft-design Waiting). */
const RAIL_APP_OPENING_SHOW_AFTER_MS = 200;

/**
 * The App's page on its way (#proj-workspace:#441, Kirby 86e78cb9): the shell holds the native view hidden until the
 * page has drawn its first document, silent sign-in hops included, and its place says so: the md spinner, "Opening
 * <App>" under it, on the page area's own colour. Only after RAIL_APP_OPENING_SHOW_AFTER_MS.
 */
function RailAppOpening({ title }: { title: string }) {
  const { formatMessage } = useIntl();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), RAIL_APP_OPENING_SHOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!shown) return null;
  return <PanelLoading label={formatMessage({ id: "layout.railApp.opening" }, { app: title })} className="absolute inset-0 flex flex-col bg-layer-card" testId="rail-app-opening" />;
}
