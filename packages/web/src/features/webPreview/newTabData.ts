import { useMemo } from "react";
import { useIntl } from "react-intl";
import type { DesktopWebPreviewRecentPage, RailPlace, RailPlaceApp } from "@botiverse/raft-shared";

import { useRailPlacesStore } from "../../store/railPlacesStore";
import { useServerStore } from "../../store/serverStore";
import { useBrowserRecentStore } from "./browserRecentStore";
import { browserOf, useBrowserTabsStore } from "./browserTabsStore";

export const RECENT_MAX = 5;

export function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** An address without its fragment: two tabs on one page's anchors are the same page. */
export function pageKey(url: string | null): string | null {
  if (!url) return null;
  const hash = url.indexOf("#");
  return hash < 0 ? url : url.slice(0, hash);
}

/** The Apps on the rail first, in the rail's order, then the rest by name. */
export function railFirstOrder(apps: readonly RailPlaceApp[], places: readonly RailPlace[], locale = "en"): RailPlaceApp[] {
  const collator = new Intl.Collator(locale, { sensitivity: "base", numeric: true });
  const rail = places.flatMap((place) => (place.kind === "app" ? [place.app.clientId] : []));
  const onRail = rail.flatMap((id) => apps.filter((app) => app.clientId === id));
  return [...onRail, ...apps.filter((app) => !rail.includes(app.clientId)).sort((a, b) => collator.compare(a.name, b.name))];
}

/** Current Server's placeable Apps, rail Apps first in rail order, then the rest by name. */
export function useNewTabApps(): RailPlaceApp[] {
  const { locale } = useIntl();
  const snapshot = useRailPlacesStore((s) => s.snapshot);
  const currentServerId = useServerStore((s) => s.current?.id ?? null);
  return useMemo(() => {
    if (!snapshot) return [];
    if (currentServerId !== null && snapshot.serverId !== currentServerId) return [];
    return railFirstOrder(snapshot.placeableApps, snapshot.places, locale);
  }, [currentServerId, locale, snapshot]);
}

/** Recent pages for the current Server, newest first, excluding pages open in this browser (own + pinned tabs). */
export function useNewTabRecent(conversationId: string): DesktopWebPreviewRecentPage[] {
  const pages = useBrowserRecentStore((s) => s.pages);
  const recentServerId = useBrowserRecentStore((s) => s.serverId);
  const currentServerId = useServerStore((s) => s.current?.id ?? null);
  const browser = useBrowserTabsStore((s) => browserOf(s, conversationId));
  return useMemo(() => {
    if (currentServerId !== null && recentServerId !== null && recentServerId !== currentServerId) return [];
    const open = new Set<string>();
    for (const tab of browser?.tabs ?? []) {
      const urlKey = pageKey(tab.url);
      if (urlKey) open.add(urlKey);
      const askedKey = pageKey(tab.askedUrl);
      if (askedKey) open.add(askedKey);
    }
    return pages.filter((page) => {
      const key = pageKey(page.url);
      return key !== null && !open.has(key);
    });
  }, [browser, currentServerId, pages, recentServerId]);
}
