import { useCallback } from "react";
import { useIntl } from "react-intl";
import { Info, Link, RotateCw } from "lucide-react";
import { ContextMenuItem, ContextMenuSeparator } from "@botiverse/raft-ui";
import { railBrowserOwner } from "@botiverse/raft-shared";
import type { RailPlaceApp } from "@botiverse/raft-shared";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { installedAppDetailSearch } from "../../features/apps/useAppBotLink";
import { copyTextToClipboard } from "../../utils/selectMarkdown";
import { useServerStore } from "../../store/serverStore";
import { railAppLink, railAppsOpenInMain, reloadRailApp } from "../../features/webPreview/railAppTabs";
import { useBrowserTabsStore } from "../../features/webPreview/browserTabsStore";
import { showToast } from "../toastBridge";

/**
 * An App's own actions, one definition wherever an App's menu shows them: first in its place's menu (AppRail rules,
 * as in a pushed App page's ⋮; RailPlaceMenu), and an App's page tab under workspace tabs. Reload, where the App
 * opens in the main area (a shell that shows it there; disabled until its page is open), Copy link (the page it
 * is on there, else its homepage), App details. Never Open in browser: the system browser isn't signed in to Raft.
 */
export function AppPlaceMenuItems({ app }: { app: RailPlaceApp }) {
  const { formatMessage } = useIntl();
  const nav = useAppNavigate();
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const inMain = railAppsOpenInMain();
  const owner = inMain && serverId ? railBrowserOwner(serverId, app.clientId) : null;
  const hasPage = useBrowserTabsStore((s) => (owner ? s.browsers[owner] !== undefined : false));
  const reload = useCallback(() => {
    if (owner) reloadRailApp(owner);
  }, [owner]);
  const copyLink = useCallback(() => {
    void copyTextToClipboard(railAppLink(owner, app.homepageUrl)).then(
      () => showToast({ title: formatMessage({ id: "layout.railPlaces.linkCopied" }), type: "success" }),
      () => {},
    );
  }, [app.homepageUrl, formatMessage, owner]);
  const openDetails = useCallback(() => nav.toApps(installedAppDetailSearch(app.clientId)), [app.clientId, nav]);
  return (
    <>
      {inMain ? (
        <ContextMenuItem onClick={reload} disabled={!hasPage} data-testid="rail-place-menu-reload">
          <RotateCw aria-hidden />
          <span>{formatMessage({ id: "layout.railPlaces.reload" })}</span>
        </ContextMenuItem>
      ) : null}
      <ContextMenuItem onClick={copyLink} data-testid="rail-place-menu-copy-link">
        <Link aria-hidden />
        <span>{formatMessage({ id: "layout.railPlaces.copyLink" })}</span>
      </ContextMenuItem>
      <ContextMenuItem onClick={openDetails} data-testid="rail-place-menu-app-details">
        <Info aria-hidden />
        <span>{formatMessage({ id: "layout.railPlaces.appDetails" })}</span>
      </ContextMenuItem>
      <ContextMenuSeparator />
    </>
  );
}
