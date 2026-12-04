import { useCallback, useMemo, useRef, useState } from "react";
import type { HTMLAttributes, MouseEvent } from "react";
import { useIntl } from "react-intl";
import { ArrowUpRight, Info, Link, RotateCw } from "lucide-react";
import {
  AppRailItem,
  AppRailItemIcon,
  AppRailItemLabel,
  ContextMenuItem,
  ContextMenuSeparator,
  DropdownMenuItem,
  DropdownMenuShortcut,
} from "@botiverse/raft-ui";
import { railBrowserOwner } from "@botiverse/raft-shared";
import type { RailPlaceApp } from "@botiverse/raft-shared";
import Tooltip from "../ui/Tooltip";
import AvatarSlot from "../ui/AvatarSlot";
import { opensInNewTabAriaLabel } from "../ui/LeavingRaftMark";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { installedAppDetailSearch } from "../../features/apps/useAppBotLink";
import { copyTextToClipboard } from "../../utils/selectMarkdown";
import { useServerStore } from "../../store/serverStore";
import { railAppLink, railAppsOpenInMain, reloadRailApp } from "../../features/webPreview/railAppTabs";
import { useBrowserTabsStore } from "../../features/webPreview/browserTabsStore";
import { showToast } from "../toastBridge";
import { prefetchRailPlaces, useOpenRailApp, useRailAppOpensInRaft } from "./railPlaceActions";
import { useRailDragging } from "./railDrag";
import type { RailTabDragProps } from "./RailPlacesNav";
import type { MoreItemDrag } from "./railPlaceDrag";
import { longPressOwnerProps } from "../../lib/longPressOwner";

const TOOLTIP_RIGHT = { side: "right" } as const;

/**
 * Where an App's place ends in ↗ (it leaves Raft), the icon's corner under
 * the mark is cut away rather than covered with a plate: the item's hover
 * and selected fills show through round the mark (raft-design app-rail,
 * #1422). The mark is 12px on the icon's corner; the cut-out is its circle
 * and a 2px gap. A mask clips everything outside its box, so the masked box
 * reaches 1.5px past the icon (padding, taken back by a negative margin): the
 * initials sticker keeps its edge (raft-ui Avatar's `--sticker-edge` ring,
 * which is what shows its ink border on the ink rail in dark), and the cut-out
 * is 1.5px wider to stay where it was on the icon.
 */
const APP_ICON_MARK_CUTOUT = "-m-[1.5px] p-[1.5px] [mask-image:radial-gradient(circle_at_100%_100%,transparent_9.5px,#000_10px)]";

const APP_ICON_CLASS = "!size-5 !rounded-[5px]";

/**
 * An App's registered icon as a bare icon, 20px with a 5px corner (AppRail anatomy; raft-design shape.md, "App
 * icons"): once it has loaded, only the icon, with no plate behind it, so an icon with transparent corners shows
 * nothing round it. Until it has loaded, and where it has none or it doesn't load, the App's initials on the
 * sticker: on a narrow rail they are the item's only label. Never a blank square.
 */
export function RailAppIcon({ app, cutout = false }: { app: RailPlaceApp; cutout?: boolean }) {
  // Its loading belongs to one address.
  return <RailAppIconImage key={app.iconUrl ?? ""} app={app} cutout={cutout} />;
}

function RailAppIconImage({ app, cutout }: { app: RailPlaceApp; cutout: boolean }) {
  const [state, setState] = useState<"loading" | "loaded" | "failed">(app.iconUrl ? "loading" : "failed");
  const imageRef = useCallback((image: HTMLImageElement | null) => {
    if (image?.complete && image.naturalWidth > 0) setState("loaded");
  }, []);
  const onLoad = useCallback(() => setState("loaded"), []);
  const onError = useCallback(() => setState("failed"), []);
  return (
    <span className={`relative inline-flex shrink-0 ${cutout ? APP_ICON_MARK_CUTOUT : "size-5"}`} data-testid="rail-app-icon" data-icon-state={state}>
      {state === "loaded" ? null : (
        <AvatarSlot
          context="menu-item"
          type="app"
          appAvatarUrl={null}
          appInitials={app.name.trim().slice(0, 2).toUpperCase() || "A"}
          className={APP_ICON_CLASS}
        />
      )}
      {app.iconUrl && state !== "failed" ? (
        <img
          ref={imageRef}
          src={app.iconUrl}
          alt=""
          draggable={false}
          onLoad={onLoad}
          onError={onError}
          className={state === "loaded" ? "block size-5 rounded-[5px] object-cover" : "absolute inset-0 size-5 opacity-0"}
          data-testid="rail-app-icon-image"
        />
      ) : null}
    </span>
  );
}

/**
 * An App's place: its icon, its name in the tooltip. A link to the App's homepage. On a shell that shows the App in
 * the main area (step 3) a click opens its page there, and the item is selected while it shows (`selected`). On a
 * shell without, it opens as the App's tab beside the conversation on screen or the last one opened, never
 * selected (Chat is). On the web it leaves Raft: it ends in ↗ and says it opens a new tab (navigation.md, "Links
 * that leave Raft"), never selected.
 */
export function AppPlaceButton({ app, selected, dragProps, guardClick }: {
  app: RailPlaceApp;
  selected: boolean;
  dragProps: RailTabDragProps;
  guardClick: (onClick: (event: MouseEvent) => void) => (event: MouseEvent) => void;
}) {
  const { formatMessage } = useIntl();
  const ref = useRef<HTMLAnchorElement | null>(null);
  const inRaft = useRailAppOpensInRaft(app.homepageUrl, ref);
  const openApp = useOpenRailApp();
  const dragging = useRailDragging();
  const onClick = useMemo(() => guardClick((event) => openApp(event as MouseEvent<HTMLElement>, app)), [app, guardClick, openApp]);
  const label = inRaft ? app.name : opensInNewTabAriaLabel(formatMessage, app.name);
  return (
    <Tooltip content={app.name} contentProps={TOOLTIP_RIGHT} disabled={dragging}>
      <AppRailItem
        {...(dragProps as HTMLAttributes<HTMLElement>)}
        ref={ref as React.Ref<HTMLButtonElement>}
        nativeButton={false}
        render={<a href={app.homepageUrl} target="_blank" rel="noopener noreferrer" aria-label={label} aria-current={selected ? "page" : undefined} />}
        selected={selected}
        aria-label={label}
        onClick={onClick}
        onPointerEnter={prefetchRailPlaces}
        onFocus={prefetchRailPlaces}
        data-testid="left-rail-app-place"
        data-app-client-id={app.clientId}
        className="size-(--rail-item) [@media(max-height:600px)]:h-9 [@media(max-height:600px)]:w-9"
      >
        <AppRailItemIcon className="relative">
          <RailAppIcon app={app} cutout={!inRaft} />
          {inRaft ? null : (
            <ArrowUpRight
              aria-hidden="true"
              className="absolute -right-1.5 -bottom-1.5 !size-3"
              data-testid="left-rail-app-place-external"
            />
          )}
        </AppRailItemIcon>
        <AppRailItemLabel>{label}</AppRailItemLabel>
      </AppRailItem>
    </Tooltip>
  );
}

/**
 * An App's row in More: as its rail item, a link to its homepage that opens the App the same way. With `drag`, a
 * pointer or a finger's hold drags it out onto the rail (RailPlacesNav).
 */
export function MoreAppItem({ app, selected = false, drag }: { app: RailPlaceApp; selected?: boolean; drag?: MoreItemDrag }) {
  const { formatMessage } = useIntl();
  const ref = useRef<HTMLDivElement | null>(null);
  const inRaft = useRailAppOpensInRaft(app.homepageUrl, ref);
  const openApp = useOpenRailApp();
  const onClick = useCallback((event: MouseEvent<HTMLElement>) => openApp(event, app), [app, openApp]);
  const setDragNode = drag?.setNodeRef;
  const setRef = useCallback((node: HTMLDivElement | null) => {
    ref.current = node;
    setDragNode?.(node);
  }, [setDragNode]);
  return (
    <DropdownMenuItem
      ref={setRef}
      onPointerDown={drag?.onPointerDown}
      onTouchStart={drag?.onTouchStart}
      render={<a href={app.homepageUrl} target="_blank" rel="noopener noreferrer" aria-label={inRaft ? app.name : opensInNewTabAriaLabel(formatMessage, app.name)} />}
      onClick={onClick}
      onPointerEnter={prefetchRailPlaces}
      onFocus={prefetchRailPlaces}
      data-testid="left-rail-more-app"
      data-rail-more-place=""
      data-app-client-id={app.clientId}
      data-selected={selected ? "true" : undefined}
      data-drag-origin={drag?.dragging ? "" : undefined}
      // A finger's hold drags the App out onto the rail: the hold is the drag's (DS Tooltip › Touch screens).
      {...longPressOwnerProps(drag?.onTouchStart !== undefined)}
    >
      <RailAppIcon app={app} />
      <span>{app.name}</span>
      {inRaft ? null : (
        <DropdownMenuShortcut aria-hidden="true" className="text-inherit">
          <ArrowUpRight className="size-3.5" />
        </DropdownMenuShortcut>
      )}
    </DropdownMenuItem>
  );
}

/**
 * An App's own actions, first in its place's menu (AppRail rules, as in a pushed App page's ⋮): Reload, where the
 * App opens in the main area (a shell that shows it there; disabled until its page is open), Copy link (the page it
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
