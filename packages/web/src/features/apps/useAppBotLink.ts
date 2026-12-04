import { useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { APPS_SCOPE_PARAM } from "./appsScope";
import type { InstalledConnectedApp } from "./connected-apps/connectedAppTypes";
import { INSTALLED_APP_PARAM } from "./useAppDetailAddress";

const APP_BOT = "app_bot";

/** The Apps page search (with its `?`) that opens one installed App's detail, by the App's id (the row id, not its client_id). */
export function installedAppDetailSearch(appId: string): string {
  return `?${new URLSearchParams({ [INSTALLED_APP_PARAM]: appId }).toString()}`;
}

/** The address has the bot add link: this hook's write is the one that takes it out. */
export function hasInstalledAppLink(params: URLSearchParams): boolean {
  return params.has(APP_BOT);
}

/**
 * `?app_bot=<client_id>`, the link an App sends to get its bot added
 * (#proj-apps:#35): the public OAuth client_id (never the row id). Handled
 * once the list is read. This Server's installation of that App opens
 * (`show(app)`, which marks the detail as opened from the link) on its Bot
 * row, which takes focus and keeps the row's Add (and Don't add while no one
 * decided); a member reads who can add it. Its address then takes the link's
 * place (`show` writes `?installed_app=<app id>` in place: the link says
 * where the opening came from, and a reload keeps the App open). An
 * installed App without a bot (or with the bot UI off) opens on its plain
 * detail. Any other client_id, unknown or just not installed here, gets one
 * notice (`show(undefined)`), so the link can't tell whether a private App
 * exists, and leaves the address in one replace, the other parameters kept.
 *
 * `?installed_app=` (an App bot's profile naming its App,
 * `installedAppDetailSearch`) is the installed App's own address, read with
 * the others in useAppDetailAddress. A scope named beside the link (`?tab=`,
 * already applied by `useAppsScopeLink`) waits for this hook's write; the
 * link's App opens on Yours whatever it named.
 */
export function useAppBotLink({
  loaded,
  installedApps,
  show,
  addressed,
  closeDetail,
}: {
  loaded: boolean;
  installedApps: readonly InstalledConnectedApp[];
  show: (app: InstalledConnectedApp | undefined) => void;
  /** `show` writes the App's address in place of the link's (the Apps page); elsewhere the link just leaves. */
  addressed: boolean;
  /** Closes the detail for a way on that leaves the page (Find an admin). */
  closeDetail: () => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  // Whether the link named an App this Server doesn't have installed.
  const [notInstalled, setNotInstalled] = useState(false);
  const handleLinks = useCallback(() => {
    if (!loaded) return;
    const params = new URLSearchParams(location.search);
    const requested = params.get(APP_BOT)?.trim();
    const app = installedApps.find((entry) => entry.clientId === requested);
    setNotInstalled(!app);
    show(app);
    if (app && addressed) return;
    params.delete(APP_BOT);
    params.delete(APPS_SCOPE_PARAM);
    const search = params.toString();
    void navigate({ pathname: location.pathname, search: search ? `?${search}` : "", hash: location.hash }, { replace: true, state: location.state });
  }, [addressed, installedApps, loaded, location.hash, location.pathname, location.search, location.state, navigate, show]);
  const handleLinksFromLocation = useEffectEvent(handleLinks);
  useEffect(() => {
    if (hasInstalledAppLink(new URLSearchParams(location.search))) handleLinksFromLocation();
  }, [location.search, loaded]);
  const dismissNotInstalled = useCallback(() => setNotInstalled(false), []);
  // A member's way on from the Bot row: the Server's people, where its owners and admins are.
  const nav = useAppNavigate();
  const addLink = useMemo(() => ({
    onFindAdmin: () => {
      closeDetail();
      nav.toMembers();
    },
  }), [closeDetail, nav]);
  return { addLink, notInstalled, dismissNotInstalled };
}
