import { useCallback, useEffect } from "react";
import { useIntl } from "react-intl";
import { TAB_BAR_APPS_FEATURE_FLAG_KEY, TAB_BAR_PLACES_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { RailPlaceKey } from "@botiverse/raft-shared";
import { hostBarDrawsApps, isHostShell } from "../../embed";
import { useRailPlaces, useRailPlacesOn } from "../../components/layout/railPlaces";
import { reportRailPlacesSave, useRailPlaceActions } from "../../components/layout/railPlaceActions";
import { showUndoToast } from "../settings/administration/showUndoToast";
import { useServerStore } from "../../store/serverStore";
import { reloadRailPlaces, saveMobilePlaces, useRailPlacesStore } from "../../store/railPlacesStore";
import { useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { hostMobileEventSource } from "../../analytics/track";
import { addToPhoneBar, canRemoveFromPhoneBar, isOnPhoneBar, phoneBarCap, removeFromPhoneBar } from "./phoneNavigationBar";

/** What an App's Add to / Remove from navigation bar offers: `disabled` when Remove can't be done (the bar's only place). */
export interface AppNavigationBar {
  onList: boolean;
  toggle: () => void;
  disabled?: boolean;
}

/**
 * Add to navigation bar / Remove from navigation bar for one installed App
 * (raft-design navigation.md, "The person's places"): offered only for an App
 * the person may put on their bar here (the server's placeableApps: installed,
 * enabled, with a page, and not a guest), as Remove once it is on the list.
 * Null: nothing to offer (a bot-only App, a guest, the places not read yet,
 * or the flags below off or loading for the server).
 *
 * Which list: inside the mobile App (its WebView, isHostShell: the only host
 * that opens Raft with `embed=raft-settings-v1&shell=host`), the phone's
 * navigation bar (usePhoneAppNavigationBar), only when the App declared that its
 * bar draws Apps (`hostBar=apps`, embed.ts: mobile 1.35.0+) and behind
 * tab_bar_places_v0 and tab_bar_apps_v1 (#proj-workspace:#503; 1.34.0 declares
 * nothing and its bar can't draw them, so it gets nothing whatever the flags
 * say); anywhere else the desktop rail's list, behind workspace_tabs_v0
 * (rail_places_v0 folded into it, #proj-workspace:#500).
 */
export function useAppNavigationBar(clientId: string | null | undefined, name: string): AppNavigationBar | null {
  const host = isHostShell();
  const phone = usePhoneAppNavigationBar(host ? clientId : null, name);
  const desktop = useDesktopAppNavigationBar(host ? null : clientId, name);
  return host ? phone : desktop;
}

/**
 * Whether an App's Add to / Remove from navigation bar is offered here at all (the Apps page's ⋮ on a card): inside
 * the mobile App, `hostBar=apps` with tab_bar_places_v0 and tab_bar_apps_v1; elsewhere workspace_tabs_v0 (useRailPlacesOn). useAppNavigationBar
 * still answers null for an App that can't be a place.
 */
export function useAppNavigationBarOn(): boolean {
  const host = isHostShell();
  const phone = usePhoneBarFlagsOn(host);
  const desktop = useRailPlacesOn({ prefetch: !host });
  return host ? phone : desktop;
}

/**
 * Whether the phone's navigation bar takes Apps here: the App declared its bar draws them (`hostBar=apps`) and both
 * of the phone's navigation bar flags are on. The flags are read (and asked for) only when `asked` and declared.
 */
function usePhoneBarFlagsOn(asked: boolean): boolean {
  const declared = asked && hostBarDrawsApps();
  const placesFlag = useServerFeatureFlag(TAB_BAR_PLACES_FEATURE_FLAG_KEY, { prefetch: declared });
  const appsFlag = useServerFeatureFlag(TAB_BAR_APPS_FEATURE_FLAG_KEY, { prefetch: declared });
  return declared && placesFlag.enabled && appsFlag.enabled;
}

/** The desktop rail's list (workspace_tabs_v0): Add puts the App at the list's end, Remove takes it off with Undo. */
function useDesktopAppNavigationBar(clientId: string | null | undefined, name: string): AppNavigationBar | null {
  const on = useRailPlacesOn();
  const view = useRailPlaces();
  const actions = useRailPlaceActions();
  const id = clientId?.toLowerCase() ?? null;
  const key: RailPlaceKey | null = id ? `app:${id}` : null;
  const placeable = Boolean(id && view.ready && view.placeableApps.some((app) => app.clientId === id));
  const onList = Boolean(key && view.places.some((place) => place.key === key));
  const toggle = useCallback(() => {
    if (!key) return;
    if (onList) actions.remove(key, name);
    else actions.add(key);
  }, [actions, key, name, onList]);
  if (!on || !key || !view.ready || (!placeable && !onList)) return null;
  return { onList, toggle };
}

/**
 * The phone's navigation bar, from the Apps page inside the mobile App (Lagoon, #proj-mobile:#455): the first
 * `mobileBarCount` (4 when never saved) of the person's phone-and-tablet places, at most this phone's own cap (5 in
 * the Android App, 4 on an iPhone or an unknown platform: the WebView's user agent, hostMobileEventSource;
 * #proj-mobile:#463); the server holds only the count chosen. On the bar: Remove from navigation
 * bar, which takes it to the front of what is under the server tab (disabled while it is the bar's only place);
 * else Add to navigation bar (phoneNavigationBar.ts). Each writes the whole list and the count at their version
 * (saveMobilePlaces: a 409 is done again once on the list the server has). The App's WebView reads no sidebar
 * order of its own, so this reads it once when it is on and the list isn't here yet. Off (no `hostBar=apps`, either
 * flag off or loading), outside the mobile App, or for an App that can't be a place: null.
 */
function usePhoneAppNavigationBar(clientId: string | null | undefined, name: string): AppNavigationBar | null {
  const { formatMessage } = useIntl();
  // Asked only inside the mobile App (useAppNavigationBar passes null elsewhere): nothing is read otherwise.
  const on = usePhoneBarFlagsOn(clientId !== null && clientId !== undefined);
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const snapshot = useRailPlacesStore((s) => (serverId && s.snapshot?.serverId === serverId ? s.snapshot : null));
  const mobile = snapshot?.mobile ?? null;
  const read = Boolean(mobile);
  useEffect(() => {
    if (!on || !serverId || read) return;
    void reloadRailPlaces(serverId);
  }, [on, read, serverId]);
  // The App's WebView may sit in the background while the person changes the bar on the App's own screens (a push
  // can't reach a page whose socket is asleep): read the list again each time the page shows.
  useEffect(() => {
    if (!on || !serverId) return undefined;
    const onShow = () => {
      if (document.visibilityState === "visible") void reloadRailPlaces(serverId);
    };
    document.addEventListener("visibilitychange", onShow);
    return () => document.removeEventListener("visibilitychange", onShow);
  }, [on, serverId]);

  const id = clientId?.toLowerCase() ?? null;
  const key = id ? `app:${id}` : null;
  const cap = phoneBarCap(hostMobileEventSource());
  const placeable = Boolean(id && snapshot?.placeableApps.some((app) => app.clientId === id));
  const onBar = Boolean(key && mobile && isOnPhoneBar(mobile, key, cap));
  const removable = Boolean(key && mobile && canRemoveFromPhoneBar(mobile, key, cap));
  const toggle = useCallback(() => {
    if (!serverId || !key) return;
    if (!onBar) {
      void saveMobilePlaces(serverId, (now) => addToPhoneBar(now, key, cap)).then((result) => reportRailPlacesSave(result, formatMessage));
      return;
    }
    let written: { keys: string[]; barCount: number } | null = null;
    let before: { keys: string[]; barCount: number | null } | null = null;
    void saveMobilePlaces(serverId, (now) => {
      written = removeFromPhoneBar(now, key, cap);
      before = written ? { keys: [...now.keys], barCount: now.barCount } : null;
      return written;
    }).then((result) => {
      reportRailPlacesSave(result, formatMessage);
      if (result !== "saved") return;
      showUndoToast({
        title: formatMessage({ id: "layout.railPlaces.removed" }, { name }),
        serverId,
        formatMessage,
        // Back as it was, unless the bar changed since (another device, another save): then say so, change nothing.
        undo: () => {
          void saveMobilePlaces(serverId, (now) => (
            written && before && now.barCount === written.barCount && now.keys.join("\n") === written.keys.join("\n") ? before : null
          )).then((undone) => reportRailPlacesSave(undone === "skipped" ? "conflict" : undone, formatMessage));
        },
      });
    });
  }, [cap, formatMessage, key, name, onBar, serverId]);
  if (!on || !key || !mobile || (!placeable && !onBar)) return null;
  return onBar ? { onList: true, toggle, disabled: !removable } : { onList: false, toggle };
}
