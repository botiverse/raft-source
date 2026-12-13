import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { MouseEvent, RefObject } from "react";
import { useIntl } from "react-intl";
import { useLocation, useNavigate } from "react-router-dom";
import type { IntlShape } from "react-intl";
import type { RailPlaceApp, RailPlaceKey } from "@botiverse/raft-shared";
import { showToast } from "../toastBridge";
import { showUndoToast } from "../../features/settings/administration/showUndoToast";
import { useServerStore } from "../../store/serverStore";
import { useAuthStore } from "../../store/authStore";
import { useChannelStore } from "../../store/channelStore";
import type { Channel } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import { EMPTY_RECENT_CONVERSATION_IDS, getRecentConversationScopeKey, useRecentConversationStore } from "../../store/recentConversationStore";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import {
  ensureFreshRailPlaces,
  railPlacesFresh,
  saveRailPlaces,
  showUnavailableRailApp,
  usableRailApp,
  usableRailAppOn,
  useRailPlacesStore,
} from "../../store/railPlacesStore";
import type { RailPlacesSaveResult } from "../../store/railPlacesStore";
import { useRaftPermalinkHostnames } from "../../store/raftAppHosts";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { isPlainClick, openAppBeside, openAppBesideConversation } from "../../features/webPreview/webLinkOpen";
import { registerRailPageOpener } from "../../features/webPreview/pageOpener";
import { openObject } from "../../workspace/openObject";
import type { OpenOptions, PageObjectRef } from "../../workspace/openObject";
import { mouseTriggerOf, triggerElementOf } from "../../workspace/legacyOpeners/triggerElement";
import { isHTMLElementNode } from "../../utils/ownerDocument";
import type { AppLinkElsewhere } from "../../features/webPreview/webLinkOpen";
import { useOpensInRaft } from "../../features/webPreview/useOpensInRaft";
import { canShowWebPreview, openWebPreviewInNewTab, webPreviewTarget } from "../../features/webPreview/webPreviewStore";
import { openRailAppAt, railAppsOpenInMain, returnRailAppHome } from "../../features/webPreview/railAppTabs";
import { trackWebPreviewOpened } from "../../analytics/webPreview";
import { readRailAppsInMainFlagState } from "../../workspace/workspaceTabsFlag";
import { isRailKeptPlaceId, railBrowserOwner } from "@botiverse/raft-shared";
import { useLiveLocation } from "../../hooks/useLiveLocation";
import { addPlace, removePlace } from "./railPlaceList";

/**
 * What changing the person's places does (raft-design navigation.md, "The
 * person's places"), the same from the rail item's menu, More, Edit
 * navigation bar and an App's Add / Remove from navigation bar: one write of
 * the whole list (railPlacesStore saveRailPlaces). A write another client got
 * in first shows the list the server has and says so; any other failure puts
 * the list back and says so.
 */

/** The keys on the current server's list now, or null while it isn't the server's (nothing to write yet). */
function currentKeys(serverId: string): RailPlaceKey[] | null {
  const snapshot = useRailPlacesStore.getState().snapshot;
  return snapshot?.serverId === serverId ? snapshot.places.map((place) => place.key) : null;
}

export function reportRailPlacesSave(result: RailPlacesSaveResult, formatMessage: IntlShape["formatMessage"]): void {
  if (result === "conflict") showToast({ title: formatMessage({ id: "layout.railPlaces.conflict" }), type: "warning" });
  else if (result === "failed") showToast({ title: formatMessage({ id: "layout.railPlaces.saveFailed" }), type: "error" });
}

export function useRailPlaceActions() {
  const { formatMessage } = useIntl();
  const serverId = useServerStore((s) => s.current?.id ?? null);

  const save = useCallback(async (keys: readonly RailPlaceKey[] | null): Promise<RailPlacesSaveResult> => {
    if (!serverId) return "skipped";
    const result = await saveRailPlaces(serverId, keys);
    reportRailPlacesSave(result, formatMessage);
    return result;
  }, [formatMessage, serverId]);

  /** Applied at once, with Undo in a toast ("Removed Notes from your navigation bar"); Undo puts it back where it was. */
  const remove = useCallback((key: RailPlaceKey, name: string) => {
    // Chat and Activity stay on the list (the server would put them back).
    if (!serverId || isRailKeptPlaceId(key)) return;
    const keys = currentKeys(serverId);
    if (!keys?.includes(key)) return;
    const at = keys.indexOf(key);
    void save(removePlace(keys, key));
    showUndoToast({
      title: formatMessage({ id: "layout.railPlaces.removed" }, { name }),
      serverId,
      formatMessage,
      undo: () => {
        const now = currentKeys(serverId);
        if (!now || now.includes(key)) return;
        const next = [...now];
        next.splice(Math.min(at, next.length), 0, key);
        void save(next);
      },
    });
  }, [formatMessage, save, serverId]);

  const add = useCallback((key: RailPlaceKey) => {
    if (!serverId) return;
    const keys = currentKeys(serverId);
    if (!keys || keys.includes(key)) return;
    void save(addPlace(keys, key));
  }, [save, serverId]);

  return { save, remove, add };
}

/** Raft Desktop on a shell that keeps the tab list: an App opens there as its tab, inside Raft (openAppBeside). */
function appTabsShell(): boolean {
  return Boolean(getDesktopBridge()?.webPreview?.tabs?.list);
}

interface RecentConversation {
  kind: "channel" | "dm";
  id: string;
}

/**
 * The conversation opened most recently on this server (recentConversationStore, which the channel and DM routes
 * write, as ⌘K's recent conversations read it) that is still there to open: in the store (findStoredChannel), not
 * archived, not a DM the person hid, not a Lounge or a thread (which the routes don't record either).
 */
export function firstRecentConversation(
  recentIds: readonly string[],
  stored: { channels: Channel[]; dmChannels: Channel[] },
  hiddenDmIds: readonly string[],
): RecentConversation | null {
  for (const id of recentIds) {
    const channel = findStoredChannel(stored, id);
    if (!channel || channel.archivedAt || channel.loungeAgentId || channel.type === "thread") continue;
    if (channel.type === "dm") {
      if (!hiddenDmIds.includes(id)) return { kind: "dm", id };
      continue;
    }
    return { kind: "channel", id };
  }
  return null;
}

function recentIdsFor(scopes: ReturnType<typeof useRecentConversationStore.getState>["scopes"], serverId: string | null | undefined, userId: string | null | undefined): readonly string[] {
  const scopeKey = getRecentConversationScopeKey(serverId, userId);
  return (scopeKey ? scopes[scopeKey]?.channelIds : undefined) ?? EMPTY_RECENT_CONVERSATION_IDS;
}

function readRecentConversation(serverId: string): RecentConversation | null {
  return firstRecentConversation(
    recentIdsFor(useRecentConversationStore.getState().scopes, serverId, useAuthStore.getState().user?.id),
    useChannelStore.getState(),
    useServerStore.getState().sidebarOrder.hiddenDmIds,
  );
}

function useHasRecentConversation(): boolean {
  const serverId = useServerStore((s) => s.current?.id);
  const userId = useAuthStore((s) => s.user?.id);
  const recentIds = useRecentConversationStore((s) => recentIdsFor(s.scopes, serverId, userId));
  const channels = useChannelStore((s) => s.channels);
  const dmChannels = useChannelStore((s) => s.dmChannels);
  const hiddenDmIds = useServerStore((s) => s.sidebarOrder.hiddenDmIds);
  return useMemo(
    () => firstRecentConversation(recentIds, { channels, dmChannels }, hiddenDmIds) !== null,
    [channels, dmChannels, hiddenDmIds, recentIds],
  );
}

/**
 * Whether a plain click on an App's place (the rail item, its row in More) keeps the person in Raft: in Raft Desktop
 * it opens as the App's tab, beside the conversation on screen or the last one opened (useOpenRailApp). Then it takes
 * no ↗ and no "(opens in a new tab)" (raft-design navigation.md, "Links that leave Raft"); on the web, and in Raft
 * Desktop before any conversation was ever opened here, it opens a new tab and takes both.
 */
export function useRailAppOpensInRaft(href: string, ref: RefObject<HTMLElement | null>): boolean {
  const beside = useOpensInRaft(href, ref, { appLink: true });
  const recent = useHasRecentConversation();
  return beside || (recent && appTabsShell()) || railAppsOpenInMain();
}

/** An App's page in the main area (task #415 step 3): `/s/<slug>/app/<clientId>`. */
export function railAppPagePath(serverSlug: string, clientId: string): string {
  return `/s/${serverSlug}/app/${encodeURIComponent(clientId)}`;
}

/**
 * The App whose page fills the main area now (its clientId), or null: only on a shell that shows it there
 * (railAppsOpenInMain); elsewhere an App's place is never selected, as it opens beside a conversation or in a new
 * tab (AppRail: an App's item takes the selected sticker only when the App fills the main area).
 */
export function useRailAppOnScreen(): string | null {
  const slug = useServerStore((s) => s.current?.slug ?? null);
  const { pathname } = useLocation();
  if (!slug || !railAppsOpenInMain()) return null;
  const prefix = `/s/${slug}/app/`;
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length).replace(/\/+$/, "");
  return rest && !rest.includes("/") ? decodeURIComponent(rest) : null;
}

/**
 * Opening an App's place. On a shell that keeps rail-owned browsers (step 3 of
 * #415), the App's page in the main area. Else, in Raft Desktop with its tabbed browser, beside the conversation as the App's tab,
 * signed in (openAppBeside); with no conversation on screen, the one opened
 * most recently comes back (Chat is then what's selected) with the App's tab
 * beside it. Only with no conversation to go back to at all does it open the
 * homepage in the system browser. On the web, its homepage in a new tab (the
 * link's own way). Before it opens, the places must be recent
 * (ensureFreshRailPlaces; pointing at the item reads them): an App that isn't
 * usable any more (paused, uninstalled since the last read) opens its empty
 * state in the main area instead (RailPlaceUnavailable). The App's page in the
 * main area doesn't wait for that read when the last one lists the App: it
 * opens at once and the read runs behind it, as the page closes itself into
 * the empty state when a read drops its App. Beside a conversation it waits:
 * nothing there closes an App's tab a read drops. A click with a modifier is
 * the link's own. The click opens through openObject (`from: "rail"`,
 * useOpenRailApp); these rules are the page opener's, registered once by the
 * rail (useRailPageOpener), which holds the router.
 */
export function useRailPageOpener(): void {
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const serverSlug = useServerStore((s) => s.current?.slug ?? null);
  const raftHostnames = useRaftPermalinkHostnames();
  const nav = useAppNavigate();
  const navigate = useNavigate();
  const liveLocation = useLiveLocation();
  // The page opener's way to open an App's place (registerRailPageOpener): the router is here. True where the click
  // is the app's (openObject then prevents the link's own new tab), false where the link opens its homepage itself.
  const open = useCallback((ref: PageObjectRef, opts: OpenOptions): boolean => {
    const click = mouseTriggerOf(opts);
    const clientId = ref.app?.clientId;
    if (!serverId || !clientId || !ref.url || !click || !isPlainClick(click)) return false;
    const trigger = triggerElementOf(opts);
    const anchor = isHTMLElementNode(trigger) ? trigger : null;
    // The App as its place shows it, read now: after the read below it may be gone, and its empty state names it.
    const app = { clientId, name: usableRailApp(serverId, clientId)?.name ?? anchor?.dataset.appName ?? clientId };
    // Step 3: on a shell that shows it there, the App's own page in the main area (RailAppPage), its item selected.
    if (serverSlug && railAppsOpenInMain()) {
      const page = railAppPagePath(serverSlug, app.clientId);
      // Clicked again while its page shows: where that is off the App's origin (a sign-in on the way, a page it
      // went to), back to its homepage; else it stays as it is. From elsewhere, the page where it was left.
      const onPage = liveLocation().pathname === page;
      const go = () => {
        const usable = usableRailApp(serverId, app.clientId);
        if (!usable) showUnavailableRailApp({ serverId, clientId: app.clientId, name: app.name });
        else if (onPage) returnRailAppHome(railBrowserOwner(serverId, app.clientId), usable.homepageUrl);
        else {
          navigate(page);
          trackWebPreviewOpened("rail_app", "main");
        }
      };
      if (railPlacesFresh(serverId)) go();
      else if (usableRailApp(serverId, app.clientId)) {
        // The last read lists it: its page at once, and the places read again behind it. A read that drops it closes
        // its page and shows its empty state there (RailAppPage), so nothing waits on that read.
        go();
        void ensureFreshRailPlaces(serverId);
      } else void ensureFreshRailPlaces(serverId).then(go);
      return true;
    }
    const desktopTabs = appTabsShell();
    const unavailable = () => showUnavailableRailApp({ serverId, clientId: app.clientId, name: app.name });
    if (!desktopTabs && railPlacesFresh(serverId)) {
      // The link opens the homepage itself, at once (no popup blocker).
      if (usableRailApp(serverId, app.clientId)) return false;
      unavailable();
      return true;
    }
    void ensureFreshRailPlaces(serverId).then(() => {
      const usable = usableRailApp(serverId, app.clientId);
      if (!usable) {
        unavailable();
        return;
      }
      if (desktopTabs) {
        if (openAppBeside(usable.homepageUrl, anchor, raftHostnames)) {
          trackWebPreviewOpened("rail_app", "beside");
          return;
        }
        const recent = readRecentConversation(serverId);
        if (recent && openAppBesideConversation(usable.homepageUrl, recent.id, raftHostnames)) {
          trackWebPreviewOpened("rail_app", "beside");
          if (recent.kind === "dm") nav.toDm(recent.id);
          else nav.toChannel(recent.id);
          return;
        }
      }
      openWebPreviewInNewTab(usable.homepageUrl);
    });
    return true;
  }, [liveLocation, nav, navigate, raftHostnames, serverId, serverSlug]);
  useLayoutEffect(() => registerRailPageOpener(open), [open]);
}

/** An App's place clicked (its rail item, its row in More): through openObject, from the rail (useRailPageOpener's rules). */
export function useOpenRailApp() {
  return useCallback((event: MouseEvent<HTMLElement>, app: RailPlaceApp) => {
    openObject({ kind: "page", url: app.homepageUrl, app: { clientId: app.clientId } }, { from: "rail", trigger: event });
  }, []);
}

/**
 * Where an App's link that no conversation on screen can take opens instead (raft-design navigation.md: a link to an
 * installed App opens in Raft, never by How web links open): on a shell that keeps rail-owned browsers with the
 * workspace tabs on (readRailAppsInMainFlagState), the App's page in the main area (the
 * page its place opens, on the rail or not), sent to the link's page (openRailAppAt), for the App whose homepage is
 * on the link's origin; else, as an App's place opens
 * there (useOpenRailApp), its tab beside the conversation opened most recently, which comes back. Neither: false,
 * and the caller opens the system browser. WebLinkRouter sets it in Raft Desktop (setAppLinkElsewhere).
 */
export function useAppLinkElsewhere(): AppLinkElsewhere {
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const serverSlug = useServerStore((s) => s.current?.slug ?? null);
  const raftHostnames = useRaftPermalinkHostnames();
  const nav = useAppNavigate();
  // Behind a ref: react-router hands out a new navigate after a route change, and a new handler would make every
  // App link on screen ask again (useOpensInRaft).
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  useLayoutEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);
  return useMemo(() => {
    const where = (href: string) => {
      const target = webPreviewTarget(href, raftHostnames);
      if (!serverId || !target || !canShowWebPreview(target.href, true)) return null;
      const inMainOn = readRailAppsInMainFlagState(serverId) === "enabled";
      const app = serverSlug && inMainOn && railAppsOpenInMain() ? usableRailAppOn(serverId, target.href) : null;
      if (app && serverSlug) return { kind: "page" as const, url: target.href, clientId: app.clientId, serverId, serverSlug };
      const recent = appTabsShell() ? readRecentConversation(serverId) : null;
      return recent ? { kind: "recent" as const, url: target.href, recent } : null;
    };
    return {
      can: (href) => where(href) !== null,
      open: (href) => {
        const plan = where(href);
        if (plan?.kind === "page") {
          openRailAppAt(railBrowserOwner(plan.serverId, plan.clientId), plan.url);
          navigateRef.current(railAppPagePath(plan.serverSlug, plan.clientId));
          trackWebPreviewOpened("app_link", "main");
          return true;
        }
        if (plan?.kind === "recent" && openAppBesideConversation(plan.url, plan.recent.id, raftHostnames)) {
          trackWebPreviewOpened("app_link", "beside");
          if (plan.recent.kind === "dm") nav.toDm(plan.recent.id);
          else nav.toChannel(plan.recent.id);
          return true;
        }
        return false;
      },
    };
  }, [nav, raftHostnames, serverId, serverSlug]);
}

/** Pointing at (or focusing) an App's place reads the places if they aren't recent, so its click can decide at once. */
export function prefetchRailPlaces(): void {
  const serverId = useServerStore.getState().current?.id;
  if (serverId) void ensureFreshRailPlaces(serverId);
}
