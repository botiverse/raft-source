import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, HTMLAttributes, MouseEvent } from "react";
import { useIntl } from "react-intl";
import { ArrowUpRight } from "lucide-react";
import {
  AppRailItem,
  AppRailItemIcon,
  AppRailItemLabel,
  DropdownMenuItem,
  DropdownMenuShortcut,
} from "@botiverse/raft-ui";
import { railBrowserOwner } from "@botiverse/raft-shared";
import type { RailPlaceApp } from "@botiverse/raft-shared";
import Tooltip from "../ui/Tooltip";
import AvatarSlot from "../ui/AvatarSlot";
import { opensInNewTabAriaLabel } from "../ui/LeavingRaftMark";
import { prefetchRailPlaces, useOpenRailApp, useRailAppOpensInRaft } from "./railPlaceActions";
import { useRailDragging } from "./railDrag";
import type { RailTabDragProps } from "./RailPlacesNav";
import type { MoreItemDrag } from "./railPlaceDrag";
import { longPressOwnerProps } from "../../lib/longPressOwner";
import { useRailPlacesStore } from "../../store/railPlacesStore";
import { RailAppSignedInCheck } from "../../features/desktopBrowserSignIn/SignedInWithRaftNotice";
import { useRailSignedInNotice } from "../../features/desktopBrowserSignIn/signedInNoticeStore";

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
 * An App's monochrome icon as Raft draws its own icons (raft-design app-rail, "An App's monochrome icon"; #proj-apps:
 * #152): a box filled with `currentColor` and masked by the icon, so it takes the item's colour in every theme and
 * state. It is an `<svg>`, so each list sizes and colours it as it does its own icons (the rail 20px, More 16px and
 * muted, Edit navigation bar's rows 20px). The stored icon already keeps its shape in the centred 80 of 96px, so the
 * box has no padding, radius or plate. The address goes in `--app-glyph`. Under the ↗ the icon's mask is intersected
 * with one that leaves the mark's corner out (`mask-composite: intersect`, as raft-ui scroll-area.css does; not
 * `exclude`, which would fill the icon's empty space): the same 9.5px circle round the same point as
 * APP_ICON_MARK_CUTOUT's, which is 1.5px past the 20px icon's corner.
 */
const APP_GLYPH_CLASS = "[mask-image:var(--app-glyph)] [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain]";
const APP_GLYPH_CUTOUT_CLASS = "[mask-image:var(--app-glyph),radial-gradient(circle_at_21.5px_21.5px,transparent_9.5px,#000_10px)] [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain,100%_100%] [mask-composite:intersect]";

/** Monochrome icon addresses this page has loaded: a place drawn again (dragged, moved into More) draws it at once. */
const loadedGlyphs = new Set<string>();

/**
 * An App's registered icon on its place (the rail, More, Edit navigation bar): its monochrome icon where it has one,
 * drawn in the item's colour (RailAppGlyph); otherwise, or where the monochrome icon doesn't load, its logo
 * (RailAppIconImage). `logo`: the logo even where it has a monochrome icon (a page tab, which shows the App as
 * itself; raft-design app-rail).
 */
export function RailAppIcon({ app, cutout = false, logo = false }: { app: RailPlaceApp; cutout?: boolean; logo?: boolean }) {
  const glyphUrl = logo ? null : app.monochromeIconUrl;
  // Its loading belongs to one address.
  if (glyphUrl) return <RailAppGlyph key={glyphUrl} app={app} url={glyphUrl} cutout={cutout} />;
  return <RailAppIconImage key={app.iconUrl ?? ""} app={app} cutout={cutout} />;
}

/**
 * A CSS mask gives no load event, and one that fails draws nothing at all, so the icon is loaded first as an image,
 * in the CORS mode the mask is fetched in (a CDN that doesn't allow this origin fails it here too). Until it has
 * loaded, the initials sticker, as for a logo; loaded, the mask; failed, the logo, as where there is none. Never an
 * empty square. Nothing loads this address without CORS (no plain <img>): a browser may reuse a no-CORS cache entry
 * for a later CORS request and fail it (Tenny).
 */
function RailAppGlyph({ app, url, cutout }: { app: RailPlaceApp; url: string; cutout: boolean }) {
  const [state, setState] = useState<"loading" | "loaded" | "failed">(() => (loadedGlyphs.has(url) ? "loaded" : "loading"));
  useEffect(() => {
    if (loadedGlyphs.has(url)) return;
    let live = true;
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => {
      loadedGlyphs.add(url);
      if (live) setState("loaded");
    };
    image.onerror = () => {
      if (live) setState("failed");
    };
    image.src = url;
    return () => {
      live = false;
      image.onload = null;
      image.onerror = null;
    };
  }, [url]);
  if (state === "failed") return <RailAppIconImage key={app.iconUrl ?? ""} app={app} cutout={cutout} />;
  if (state === "loading") {
    return (
      <span className={`relative inline-flex shrink-0 ${cutout ? APP_ICON_MARK_CUTOUT : "size-5"}`} data-testid="rail-app-icon" data-icon-state="loading" data-icon-kind="monochrome">
        <AppInitials app={app} />
      </span>
    );
  }
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      aria-hidden="true"
      className={cutout ? APP_GLYPH_CUTOUT_CLASS : APP_GLYPH_CLASS}
      style={{ "--app-glyph": cssUrl(url) } as CSSProperties}
      data-testid="rail-app-icon"
      data-icon-state="loaded"
      data-icon-kind="monochrome"
    >
      <rect width="20" height="20" fill="currentColor" />
    </svg>
  );
}

/**
 * A CSS `url()` holding `url` as a string, so no character in it ends the value. Made absolute first: a URL in a
 * custom property may be resolved against the stylesheet that uses it rather than the page (a relative
 * `/api/integration-logos/...` where there is no CDN).
 */
function cssUrl(url: string): string {
  let absolute = url;
  try {
    absolute = new URL(url, document.baseURI).href;
  } catch {
    // Not a URL the page can resolve: as given (the preload failed it already).
  }
  return `url(${JSON.stringify(absolute)})`;
}

function AppInitials({ app }: { app: RailPlaceApp }) {
  return (
    <AvatarSlot
      context="menu-item"
      type="app"
      appAvatarUrl={null}
      appInitials={app.name.trim().slice(0, 2).toUpperCase() || "A"}
      className={APP_ICON_CLASS}
    />
  );
}

/**
 * An App's logo as a bare icon, 20px with a 5px corner (AppRail anatomy; raft-design shape.md, "App
 * icons"): once it has loaded, only the icon, with no plate behind it, so an icon with transparent corners shows
 * nothing round it. Until it has loaded, and where it has none or it doesn't load, the App's initials on the
 * sticker: on a narrow rail they are the item's only label. Never a blank square.
 */
function RailAppIconImage({ app, cutout }: { app: RailPlaceApp; cutout: boolean }) {
  const [state, setState] = useState<"loading" | "loaded" | "failed">(app.iconUrl ? "loading" : "failed");
  const imageRef = useCallback((image: HTMLImageElement | null) => {
    if (image?.complete && image.naturalWidth > 0) setState("loaded");
  }, []);
  const onLoad = useCallback(() => setState("loaded"), []);
  const onError = useCallback(() => setState("failed"), []);
  return (
    <span className={`relative inline-flex shrink-0 ${cutout ? APP_ICON_MARK_CUTOUT : "size-5"}`} data-testid="rail-app-icon" data-icon-state={state} data-icon-kind="logo">
      {state === "loaded" ? null : <AppInitials app={app} />}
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
 * For a few seconds after Raft signed the App's page in the main area in without asking, a small success check where
 * the ↗ would be, and the tooltip says so (RailAppSignedInCheck; #proj-workspace:#496).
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
  const serverId = useRailPlacesStore((state) => state.snapshot?.serverId ?? null);
  const owner = serverId ? railBrowserOwner(serverId, app.clientId) : null;
  // Only an App shown in the main area is signed in there, and that one opens in Raft (no ↗ to share the corner with).
  const signedIn = useRailSignedInNotice(owner);
  const tooltip = signedIn ? formatMessage({ id: "desktopBrowserSignIn.signedInWithoutAsking" }, { app: app.name }) : app.name;
  return (
    <Tooltip content={tooltip} contentProps={TOOLTIP_RIGHT} disabled={dragging}>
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
        data-app-name={app.name}
        className="size-(--rail-item) [@media(max-height:600px)]:h-9 [@media(max-height:600px)]:w-9"
      >
        <AppRailItemIcon className="relative">
          <RailAppIcon app={app} cutout={!inRaft || signedIn !== null} />
          {signedIn && owner ? (
            <RailAppSignedInCheck key={signedIn.key} owner={owner} notice={signedIn} />
          ) : inRaft ? null : (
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
 * pointer or a finger's hold drags it out onto the rail (RailPlacesNav). `onChosen`: More closes once it is clicked
 * (RailMore).
 */
export function MoreAppItem({ app, selected = false, drag, onChosen }: { app: RailPlaceApp; selected?: boolean; drag?: MoreItemDrag; onChosen?: () => void }) {
  const { formatMessage } = useIntl();
  const ref = useRef<HTMLDivElement | null>(null);
  const inRaft = useRailAppOpensInRaft(app.homepageUrl, ref);
  const openApp = useOpenRailApp();
  const onClick = useCallback((event: MouseEvent<HTMLElement>) => {
    openApp(event, app);
    onChosen?.();
  }, [app, onChosen, openApp]);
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
      data-app-name={app.name}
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
