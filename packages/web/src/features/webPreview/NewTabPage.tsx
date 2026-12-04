import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { useIntl } from "react-intl";
import { Globe, Laptop, X } from "lucide-react";
import { ScrollArea, Text } from "@botiverse/raft-ui";
import type { DesktopWebPreviewRecentPage, RailPlaceApp } from "@botiverse/raft-shared";

import AvatarSlot, { AvatarImageWithFallback } from "../../components/ui/AvatarSlot";
import Tooltip from "../../components/ui/Tooltip";
import { removeRecentBrowserPage } from "./browserRecentStore";
import { isLocalAddress } from "./browserTabIcons";
import { useBrowserTabsStore } from "./browserTabsStore";
import { installedAppFor, useInstalledAppsStore } from "./installedApps";
import { originOf, RECENT_MAX } from "./newTabData";

// Built-in browser New Tab page (#proj-workspace:#445):
// - Recent: pages opened lately in the side browser (App pages and sites), newest first, single row (at most 5),
//   excluding pages already open in any tab of this browser (including pinned tabs). Kept locally per (account, Server).
// - Apps: current Server's placeable Apps (`railPlacesStore.placeableApps`), rail Apps first in rail order, then the rest by name.
// Either opens in place in the current tab, carrying `app: { origin }` when the target is an installed Raft App.

const RECENT_MIN_WIDTH = 112;

/** A bare App icon at 36px, a quarter of its side for its corner (raft-design shape.md, App icons); initials until it loads. */
function TileIcon({ app }: { app: RailPlaceApp }) {
  const [state, setState] = useState<"loading" | "loaded" | "failed">(app.iconUrl ? "loading" : "failed");
  const imageRef = useCallback((image: HTMLImageElement | null) => {
    if (image?.complete && image.naturalWidth > 0) setState("loaded");
  }, []);
  return (
    <span className="relative inline-flex size-9 shrink-0" aria-hidden>
      {state === "loaded" ? null : (
        <AvatarSlot context="list-row" type="app" appAvatarUrl={null} appInitials={app.name.trim().slice(0, 2).toUpperCase() || "A"} className="!size-9 !rounded-[9px]" />
      )}
      {app.iconUrl && state !== "failed" ? (
        <img
          ref={imageRef}
          src={app.iconUrl}
          alt=""
          draggable={false}
          onLoad={() => setState("loaded")}
          onError={() => setState("failed")}
          className={state === "loaded" ? "block size-9 rounded-[9px] object-cover" : "absolute inset-0 size-9 opacity-0"}
        />
      ) : null}
    </span>
  );
}

const CELL = [
  "group/cell relative isolate min-w-0 outline-none",
  "before:pointer-events-none before:absolute before:inset-0 before:z-below before:rounded-(--radius-control) before:content-['']",
  "hover:before:bg-fill-cell-hover active:before:bg-fill-cell-press",
  "focus-visible:keyboard:before:inset-ring-2 focus-visible:keyboard:before:inset-ring-foreground",
].join(" ");

function AppTile({ app, tabIndex, onOpen }: { app: RailPlaceApp; tabIndex: number; onOpen: (app: RailPlaceApp) => void }) {
  const nameRef = useRef<HTMLSpanElement | null>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const name = nameRef.current;
    if (!name) return;
    const measure = () => setCut(name.scrollWidth > name.clientWidth + 0.5);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(name);
    return () => observer.disconnect();
  }, [app.name]);
  return (
    <Tooltip content={app.name} disabled={!cut}>
      <button
        type="button"
        tabIndex={tabIndex}
        onClick={() => onOpen(app)}
        className={`${CELL} flex flex-col items-center gap-1.5 px-1.5 pt-3 pb-2.5 text-center`}
        data-testid="newtab-app"
        data-app-name={app.name}
      >
        <TileIcon key={app.iconUrl ?? ""} app={app} />
        <span ref={nameRef} className="block w-full truncate font-sans text-footnote font-medium text-foreground">{app.name}</span>
      </button>
    </Tooltip>
  );
}

/** The page's icon at 20px: the App's registered icon (5px corner), else its favicon, else a globe or laptop. */
function RecentIcon({ page, appIcon }: { page: DesktopWebPreviewRecentPage; appIcon: string | null }) {
  const fallback = isLocalAddress(page.url)
    ? <Laptop className="size-5 text-foreground-muted" aria-hidden />
    : <Globe className="size-5 text-foreground-muted" aria-hidden />;
  const src = appIcon ?? page.favicon ?? null;
  if (!src) return <span className="flex size-5 shrink-0" aria-hidden>{fallback}</span>;
  return (
    <span className={`pointer-events-none relative flex size-5 shrink-0 overflow-hidden ${appIcon ? "rounded-[5px]" : ""}`} aria-hidden>
      <AvatarImageWithFallback src={src} fallback={fallback} className={appIcon ? "size-5 object-cover" : "size-5 object-contain"} />
    </span>
  );
}

/** The second line: the App's live name when it is an installed App's page, else the host (no `www.`, port kept). */
function recentSource(page: DesktopWebPreviewRecentPage, installedApp: RailPlaceApp | undefined): string {
  if (installedApp) return installedApp.name;
  try {
    return new URL(page.url).host.replace(/^www\./, "");
  } catch {
    return page.url;
  }
}

function RecentItem({ page, apps, tabIndex, onOpen, onRemove }: {
  page: DesktopWebPreviewRecentPage;
  apps: readonly RailPlaceApp[];
  tabIndex: number;
  onOpen: (page: DesktopWebPreviewRecentPage) => void;
  onRemove: (page: DesktopWebPreviewRecentPage) => void;
}) {
  const { formatMessage } = useIntl();
  const origins = useInstalledAppsStore((s) => s.origins);
  const icons = useInstalledAppsStore((s) => s.icons);
  const installed = page.appOrigin ? installedAppFor(page.url, origins, icons) : null;
  const matchingInstalled = installed && installed.origin === page.appOrigin ? installed : null;
  const placeableApp = matchingInstalled
    ? apps.find((each) => originOf(each.homepageUrl) === matchingInstalled.origin)
    : undefined;
  const appIcon = matchingInstalled ? (matchingInstalled.iconUrl ?? placeableApp?.iconUrl ?? null) : null;

  const source = recentSource(page, placeableApp);
  const displayTitle = page.title || source;

  const titleRef = useRef<HTMLSpanElement | null>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const title = titleRef.current;
    if (!title) return;
    const measure = () => setCut(title.scrollHeight > title.clientHeight + 0.5);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(title);
    return () => observer.disconnect();
  }, [displayTitle]);

  const remove = useCallback((event: MouseEvent) => {
    event.stopPropagation();
    onRemove(page);
  }, [onRemove, page]);

  return (
    <div className="group/recent relative flex min-w-0" role="listitem">
      <Tooltip content={displayTitle} disabled={!cut}>
        <button
          type="button"
          tabIndex={tabIndex}
          onClick={() => onOpen(page)}
          aria-keyshortcuts="Delete Backspace"
          // The pointer on its × still hovers the item: it is the item the × acts on.
          className={`${CELL} flex size-full flex-col items-start justify-start gap-1.5 px-2 pt-2.5 pb-2.5 text-left group-hover/recent:before:bg-fill-cell-hover`}
          data-testid="newtab-recent"
          data-url={page.url}
        >
          <RecentIcon page={page} appIcon={appIcon} />
          <span className="flex w-full min-w-0 flex-col gap-0.5">
            <span ref={titleRef} className="line-clamp-2 w-full font-sans text-footnote font-medium break-words text-foreground">{displayTitle}</span>
            <Text.Sans render={<span />} size="caption" variant="note" className="block w-full truncate">{source}</Text.Sans>
          </span>
        </button>
      </Tooltip>
      {/* Pointer-only remove button (the tab strip's close pattern, #296); Delete / Backspace is the keyboard's. */}
      <button
        type="button"
        tabIndex={-1}
        aria-label={formatMessage({ id: "webPreview.newTab.removeRecent" }, { title: displayTitle })}
        onClick={remove}
        className="group/remove invisible absolute top-2 right-1.5 z-raised flex size-5 cursor-pointer items-center justify-center rounded-sticker border-0 bg-transparent p-0 group-hover/recent:visible group-has-[:focus-visible]/recent:visible hover:bg-fill-medium"
        data-testid="newtab-recent-remove"
      >
        <X className="size-3.5 text-foreground-muted group-hover/remove:text-foreground" aria-hidden />
      </button>
    </div>
  );
}

/** Roving focus in a set of buttons: one Tab stop, arrow keys move, Home and End jump to the ends. */
function useRoving(selector: string, columnsOf: (items: HTMLElement[]) => number) {
  const [activeIndex, setActiveIndex] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(containerRef.current?.querySelectorAll<HTMLElement>(selector) ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    const columns = columnsOf(items);
    const step: Record<string, number> = columns > 0
      ? { ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns, ArrowUp: -columns }
      : { ArrowRight: 1, ArrowLeft: -1 };
    let next = at;
    if (event.key in step) next = at + step[event.key]!;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else return;
    event.preventDefault();
    next = Math.max(0, Math.min(items.length - 1, next));
    setActiveIndex(next);
    items[next]?.focus();
  }, [columnsOf, selector]);
  return { containerRef, activeIndex, setActiveIndex, onKeyDown };
}

const gridColumns = (items: HTMLElement[]) => {
  if (items.length === 0) return 1;
  return Math.max(1, items.filter((item) => item.offsetTop === items[0]!.offsetTop).length);
};
const oneRow = () => 0;

/** How many recent pages fit on one row: at least 112px each, at most 5, never wrapping or scrolling horizontally. */
function useRecentRoom(): [(node: HTMLDivElement | null) => void, number] {
  const [room, setRoom] = useState(RECENT_MAX);
  const observer = useRef<ResizeObserver | null>(null);
  const measure = useCallback((node: HTMLDivElement | null) => {
    observer.current?.disconnect();
    if (!node) return;
    const fit = () => setRoom(Math.max(1, Math.min(RECENT_MAX, Math.floor((node.clientWidth + 2) / (RECENT_MIN_WIDTH + 2)))));
    fit();
    if (typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(fit);
    observer.current.observe(node);
  }, []);
  return [measure, room];
}

const SECTION_LABEL_CLASS = "px-(--page-inset) pb-2";

/**
 * The New Tab page when there is something to open: a single-row Recent section (omitted when empty), then the
 * current Server's Apps grid (omitted when empty). Tab order: Address bar → Recent → Apps (one Tab stop each).
 */
export function NewTabPage({ apps, recent, conversationId, tabId }: {
  apps: readonly RailPlaceApp[];
  recent: readonly DesktopWebPreviewRecentPage[];
  conversationId: string;
  tabId: string;
}) {
  const { formatMessage } = useIntl();
  const recentLabelId = useId();
  const appsLabelId = useId();

  const openApp = useCallback((app: RailPlaceApp) => {
    const origin = originOf(app.homepageUrl);
    useBrowserTabsStore.getState().navigate(conversationId, tabId, app.homepageUrl, origin ? { app: { origin } } : undefined);
  }, [conversationId, tabId]);

  const openPage = useCallback((page: DesktopWebPreviewRecentPage) => {
    const installed = page.appOrigin ? installedAppFor(page.url) : null;
    const appOption = installed && installed.origin === page.appOrigin ? { app: { origin: installed.origin } } : undefined;
    useBrowserTabsStore.getState().navigate(conversationId, tabId, page.url, appOption);
  }, [conversationId, tabId]);

  const [measureRow, room] = useRecentRoom();
  const shown = recent.slice(0, room);
  const { containerRef: rowRef, activeIndex: rowIndex, setActiveIndex: setRowIndex, onKeyDown: onRowRovingKeyDown } = useRoving('[data-testid="newtab-recent"]', oneRow);
  const { containerRef: gridRef, activeIndex: gridIndex, onKeyDown: onGridKeyDown } = useRoving('[data-testid="newtab-app"]', gridColumns);

  const remove = useCallback((page: DesktopWebPreviewRecentPage, viaKey: boolean) => {
    const at = shown.findIndex((each) => each.url === page.url);
    const sideCard = rowRef.current?.closest<HTMLElement>("[data-side-card-focus]") ?? null;
    removeRecentBrowserPage(page.url);
    // Keep keyboard focus in place: on the item that slides into this slot, else the one before it,
    // else the first App tile (or enclosing panel) when the Recent section disappears.
    const left = recent.length - 1;
    const next = Math.max(0, Math.min(at, Math.min(room, left) - 1));
    setRowIndex(next);
    if (!viaKey) return;
    requestAnimationFrame(() => {
      if (left > 0) {
        rowRef.current?.querySelectorAll<HTMLElement>('[data-testid="newtab-recent"]')[next]?.focus();
        return;
      }
      const firstApp = gridRef.current?.querySelector<HTMLElement>('[data-testid="newtab-app"]');
      if (firstApp) firstApp.focus();
      else sideCard?.focus();
    });
  }, [gridRef, recent.length, room, rowRef, setRowIndex, shown]);

  const removeByClick = useCallback((page: DesktopWebPreviewRecentPage) => {
    remove(page, false);
  }, [remove]);

  const onRowKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Delete" || event.key === "Backspace") {
      const url = (document.activeElement as HTMLElement | null)?.getAttribute("data-url");
      const page = shown.find((each) => each.url === url);
      if (!page) return;
      event.preventDefault();
      remove(page, true);
      return;
    }
    onRowRovingKeyDown(event);
  }, [onRowRovingKeyDown, remove, shown]);

  return (
    // No Tab stop of its own when it scrolls: every item in it is one, and focus brings it into view.
    <ScrollArea className="size-full" contentClassName="pt-4 pb-4" tabIndex={-1} data-testid="newtab-page">
      {shown.length > 0 ? (
        <section className={apps.length > 0 ? "pb-4" : undefined}>
          <h3 className={SECTION_LABEL_CLASS} id={recentLabelId}>
            <Text.Sans render={<span />} size="group">{formatMessage({ id: "webPreview.newTab.recent" })}</Text.Sans>
          </h3>
          <div ref={measureRow} className="px-2">
            <div
              ref={rowRef}
              role="list"
              aria-labelledby={recentLabelId}
              onKeyDown={onRowKeyDown}
              className="grid gap-0.5"
              // Keep the same column width even when fewer items than `room` are shown.
              style={{ gridTemplateColumns: `repeat(${room}, minmax(0, 1fr))` }}
              data-testid="newtab-recent-row"
            >
              {shown.map((page, index) => (
                <RecentItem
                  key={page.url}
                  page={page}
                  apps={apps}
                  tabIndex={index === Math.min(rowIndex, shown.length - 1) ? 0 : -1}
                  onOpen={openPage}
                  onRemove={removeByClick}
                />
              ))}
            </div>
          </div>
        </section>
      ) : null}
      {apps.length > 0 ? (
        <section>
          <h3 className={SECTION_LABEL_CLASS} id={appsLabelId}>
            <Text.Sans render={<span />} size="group">{formatMessage({ id: "webPreview.newTab.apps" })}</Text.Sans>
          </h3>
          <div
            ref={gridRef}
            role="group"
            aria-labelledby={appsLabelId}
            onKeyDown={onGridKeyDown}
            className="grid grid-cols-[repeat(auto-fill,minmax(80px,1fr))] gap-0.5 px-2"
          >
            {apps.map((app, index) => (
              <AppTile key={app.clientId} app={app} tabIndex={index === Math.min(gridIndex, apps.length - 1) ? 0 : -1} onOpen={openApp} />
            ))}
          </div>
        </section>
      ) : null}
    </ScrollArea>
  );
}
