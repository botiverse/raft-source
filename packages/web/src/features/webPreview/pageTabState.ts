import { createContext, useCallback, useContext, useMemo, useState } from "react";
import type { RailPlaceApp } from "@botiverse/raft-shared";

import { railBrowserOwner } from "@botiverse/raft-shared";
import { usableRailAppOn, useRailPlacesStore } from "../../store/railPlacesStore";
import { useServerStore } from "../../store/serverStore";
import type { OpenOptions, PageObjectRef } from "../../workspace/openObject";
import type { TabPlacement, TabState } from "../../workspace/tabModule";
import { raftAppOriginOf } from "./installedApps";
import { pageIdentityOf } from "./pageIdentity";
import type { PageIdentity, PageSurface } from "./pageIdentity";
import { pagePlacement, pageTabBrowserOwner, pageTabKey, pageTabView } from "./pageTabAdapter";
import type { PageTabView } from "./pageTabAdapter";
import { pageViewPlaceOf } from "./pageViewPlace";
import { railAppsOpenInMain } from "./railAppTabs";
import { desktopBrowserTabs, desktopWebPreviewView } from "./useWebPreview";
import type { WebPreviewWidth } from "./webPreviewStore";
import { useFirstLoadBusy } from "./pageFrames";
import type { FirstLoadBusy } from "./pageFrames";

/**
 * What the page module's parts in one tab share (pageTabModule.tsx; its Provider holds it for the tab's life): which
 * page the tab is, decided once at its open (pageIdentity: the ref, never where the page goes since), how it shows
 * (PageTabView), the built-in browser it lives in, and a web page's own width and refresh count (each tab its own:
 * one tab's Refresh never reloads another's frame).
 */
export interface PageTabValue {
  identity: PageIdentity;
  surface: PageSurface;
  view: PageTabView;
  /** The address it opened on: the ref's, else (an App known by its client id alone) its homepage, once known. */
  url: string | null;
  /** The built-in browser its page lives in (view `browser`; pageTabBrowserOwner), else null. */
  owner: string | null;
  /** An App's registration here, the last one known (its name stays on the tab once it is gone). */
  app: RailPlaceApp | null;
  /** An App no longer usable here (uninstalled, paused, the person no longer allowed: a read of the places drops it). */
  appGone: boolean;
  /** The server it opened on (its name for the gone App's line). */
  serverId: string;
  /** A web page's width (the frame: phone or desktop), this tab's own. */
  width: WebPreviewWidth;
  setWidth: (width: WebPreviewWidth) => void;
  /** Refresh count of a web page's frame, this tab's own: a new one mounts the frame again. */
  reloads: number;
  reload: () => void;
  /** A web page's frame's first load (useFirstLoadBusy, this tab's frame: its address and refresh count). */
  firstLoad: FirstLoadBusy;
  /** The frame is on its first load (view `frame`): kept loaded meanwhile. */
  frameBusy: boolean;
}

export const PageTabContext = createContext<PageTabValue | null>(null);

/** The tab's shared value, inside the module's Provider (the shell mounts it around every part of the tab). */
export function usePageTab(): PageTabValue {
  const value = useContext(PageTabContext);
  if (!value) throw new Error("usePageTab: outside the page module's Provider");
  return value;
}

/**
 * Where page tabs show now: Raft Desktop on a shell whose browser keeps rail-owned browsers (an App's tab shares the
 * App's, Kirby 4459a355); else as on the web (no App tabs), the frame, or the one native view of an older shell.
 */
export function pageTabSurfaceNow(): PageSurface {
  return desktopBrowserTabs() !== null && railAppsOpenInMain() ? "desktop" : "web";
}

/** The App the person may open here whose origin is `origin`, by its client id (pageIdentity's `appOn`). */
export function pageAppOnNow(origin: string): { clientId: string } | null {
  const serverId = useServerStore.getState().current?.id;
  if (!serverId) return null;
  const app = usableRailAppOn(serverId, origin);
  return app ? { clientId: app.clientId } : null;
}

function identityNow(ref: PageObjectRef, surface: PageSurface): PageIdentity | null {
  return pageIdentityOf({ url: ref.url, clientId: ref.app?.clientId }, { surface, appOn: pageAppOnNow });
}

/**
 * The identity each ref got when its key was last asked (the shell asks as it opens a tab, before the tab's Provider
 * mounts): the tab is then what its key says, even where the server's Apps arrived in between (an App's address
 * keyed `url:` before they were known stays a web page tab, never an App tab under a web page's key).
 */
const keyedIdentities = new Map<string, PageIdentity | null>();
const KEYED_IDENTITIES_MAX = 200;

function refKey(ref: PageObjectRef, surface: PageSurface): string {
  return `${surface} ${ref.app?.clientId ?? ""} ${ref.url ?? ""}`;
}

/** The module's `key`: `app:<client id>` or `url:<address>` (pageTabAdapter pageTabKey). */
export function pageTabKeyOf(ref: PageObjectRef): string {
  const surface = pageTabSurfaceNow();
  const identity = identityNow(ref, surface);
  const at = refKey(ref, surface);
  keyedIdentities.delete(at);
  keyedIdentities.set(at, identity);
  const oldest = keyedIdentities.size > KEYED_IDENTITIES_MAX ? keyedIdentities.keys().next().value : undefined;
  if (oldest !== undefined) keyedIdentities.delete(oldest);
  return pageTabKey(identity, ref);
}

/** The identity `ref`'s key was made from (pageTabKeyOf), else what it is now. */
function openedIdentity(ref: PageObjectRef, surface: PageSurface): PageIdentity | null {
  const at = refKey(ref, surface);
  return keyedIdentities.has(at) ? keyedIdentities.get(at) ?? null : identityNow(ref, surface);
}

/**
 * In a browser: no Raft Desktop built-in browser (no `webPreview` on the desktop bridge), so no page, an App's or
 * another site's, is ever a workspace tab (pagePlacement), and none kept from before comes back (`restores`). Raft
 * Desktop, older shells included, is never this.
 */
export function pageTabsInBrowser(): boolean {
  return desktopWebPreviewView() === null;
}

/**
 * The page opens that asked for their address (#proj-workspace:#513): a link to it, wherever it was clicked, which
 * names a `url` and no `app`. An App opened as itself (its rail icon, a New tab's App row) gives its `app` and shows
 * where the person left it. Kept by the ref object from the open (placePageOpen) until the tab it opened asks its
 * browser for it (takeExplicitPageOpen): a tab read back from storage, or shown again elsewhere once it has asked,
 * never sends its browser back to the link.
 */
const explicitOpens = new WeakSet<PageObjectRef>();

/** Notes an open of `ref` (placePageOpen): explicit where it names an address and no App to open as it was left. */
export function notePageOpen(ref: PageObjectRef): void {
  if (ref.url && !ref.app) explicitOpens.add(ref);
}

/** Whether `ref` was opened just now by a link to its address (notePageOpen) and no tab has asked for it yet. */
export function isExplicitPageOpen(ref: PageObjectRef): boolean {
  return explicitOpens.has(ref);
}

/** The tab opened with `ref` asked its browser for the address: a later mount of it is not that open again. */
export function takeExplicitPageOpen(ref: PageObjectRef): void {
  explicitOpens.delete(ref);
}

/**
 * The module's `placeOpen` (pageTabAdapter pagePlacement), from what is known now. Its App identity is layout (an
 * App's tab, its page in the main area, never a tab on an older shell), asked for every page open, the rail's, a New
 * tab's and a page's request included, which have no link decision: so it stays here even where the link decision
 * already said "an App, in Raft" (`opts.inRaft.app`, #proj-workspace:#506). On Raft Desktop it is the page's identity
 * (pageIdentityOf: which App, by its client id, for the tab's key); on the web the one link classification
 * (raftAppOriginOf, `raft-app`), as the link decision reads it.
 */
export function placePageOpen(ref: PageObjectRef, opts: OpenOptions): TabPlacement | null {
  notePageOpen(ref);
  const surface = pageTabSurfaceNow();
  const identity = identityNow(ref, surface);
  const serverId = useServerStore.getState().current?.id ?? null;
  // The web: an App is its client id given or an installed App's address (pageIdentity never says App there).
  const app = surface === "desktop" ? identity?.kind === "app" : Boolean(ref.app) || (ref.url ? raftAppOriginOf(ref.url) !== null : false);
  const appShownInMain = identity?.kind === "app" && serverId !== null && pageViewPlaceOf(railBrowserOwner(serverId, identity.clientId))?.at === "main";
  return pagePlacement({ app, surface, appShownInMain, browser: pageTabsInBrowser() }, opts);
}

/** The value the Provider holds for `tab` (see PageTabValue). */
export function usePageTabValue(tab: TabState<"page">): PageTabValue {
  const currentServerId = useServerStore((s) => s.current?.id ?? "");
  // Decided once, at the tab's open: which page, on which server, how it shows.
  const [opened] = useState(() => {
    const surface = pageTabSurfaceNow();
    const identity: PageIdentity = openedIdentity(tab.ref, surface) ?? { kind: "site", key: pageTabKey(null, tab.ref), url: tab.ref.url ?? "" };
    return { surface, identity, serverId: currentServerId, view: pageTabView({ surface, nativeView: desktopWebPreviewView() !== null }) };
  });
  const { identity, serverId, surface, view } = opened;
  const clientId = identity.kind === "app" ? identity.clientId : null;
  const placesRead = useRailPlacesStore((s) => s.snapshot?.serverId === serverId);
  const app = useRailPlacesStore((s) => (clientId && s.snapshot?.serverId === serverId ? s.snapshot.placeableApps.find((each) => each.clientId === clientId) ?? null : null));
  // The App as last seen: its name stays on the tab and on its gone line.
  const [known, setKnown] = useState<RailPlaceApp | null>(app);
  if (app && app !== known) setKnown(app);
  const appGone = clientId !== null && placesRead && !app;
  const [width, setWidth] = useState<WebPreviewWidth>("desktop");
  const [reloads, setReloads] = useState(0);
  const reload = useCallback(() => setReloads((n) => n + 1), []);
  const url = tab.ref.url ?? known?.homepageUrl ?? null;
  // One frame per address and refresh: a Refresh is a fresh frame, busy again.
  const { busy, onLoad, onEvict, frameRef } = useFirstLoadBusy(`${url ?? ""}#${reloads}`);
  const firstLoad = useMemo(() => ({ busy, onLoad, onEvict, frameRef }), [busy, onEvict, onLoad, frameRef]);
  const frameBusy = view === "frame" && busy;
  const owner = view === "browser" ? pageTabBrowserOwner(identity, { serverId, tabId: tab.tabId }) : null;
  return useMemo(
    () => ({ identity, surface, view, url, owner, app: known, appGone, serverId, width, setWidth, reloads, reload, firstLoad, frameBusy }),
    [identity, surface, view, url, owner, known, appGone, serverId, width, reloads, reload, firstLoad, frameBusy],
  );
}
