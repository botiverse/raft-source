import { create } from "zustand";
import { classifyLinkTarget } from "@botiverse/raft-shared";
import api from "../../api/client";
import { raftPermalinkHostnames, useRaftPermalinkHostnames } from "../../store/raftAppHosts";
import { useServerStore } from "../../store/serverStore";
import { APP_TAB_LINK_ATTRIBUTE } from "./webLinkRouting";

/**
 * The Raft Apps installed on the current Server that the viewer can use, as their origins (GET
 * /integrations/app-origins: enabled, actively installed here, the viewer a member, no account-mode App for a guest;
 * an App's link-preview origin, and its homepage's where its Log in with Raft returns). In Raft Desktop a link to one
 * opens as that App's tab beside the conversation, whatever How web links open says (WebLinkRouter, openAppBeside).
 * Read there (WebLinkRouter mounts the loader) and in a browser while page tabs are on (followInstalledAppsOnWeb), again
 * on a Server switch, and when the window comes back after a while; nothing survives a reload. A failed read keeps
 * what was there (none, for a new Server) and is tried again after each of INSTALLED_APPS_RETRY_MS in turn (one wait
 * per failure in a row), until a read succeeds, the waits run out (the next focus starts them over) or the Server
 * changes: until then an App's link can't be told from a web page's (#proj-workspace:#479).
 *
 * `icons`: the registered icon of the App on an origin, the image Raft serves (absent from an older server, or where
 * the App has none), shown on the App's tab in the built-in browser (#proj-workspace:#420).
 */
interface InstalledAppsState {
  serverId: string | null;
  origins: readonly string[];
  icons: Readonly<Record<string, string>>;
}

export const useInstalledAppsStore = create<InstalledAppsState>(() => ({ serverId: null, origins: [], icons: {} }));

/** How old a read may be when the window comes back to the front before it is read again. */
export const INSTALLED_APPS_REFRESH_MS = 60_000;

/** The waits before a failed read is tried again, one per failure in a row; after the last, none until the next focus. */
export const INSTALLED_APPS_RETRY_MS: readonly number[] = [2_000, 4_000, 8_000, 16_000, 30_000];

let lastRead: { serverId: string; at: number } | null = null;
/** The retry waiting after failed reads: for which Server, how many failed in a row, its timer. */
let retry: { serverId: string; failures: number; timer: ReturnType<typeof setTimeout> | null } | null = null;

function cancelRetry(): void {
  if (retry?.timer) clearTimeout(retry.timer);
  retry = null;
}

/** After a failed read for `serverId`: waits the next INSTALLED_APPS_RETRY_MS and reads again, unless the Server changed meanwhile. */
function scheduleRetry(serverId: string): void {
  const failures = retry?.serverId === serverId ? retry.failures + 1 : 1;
  if (retry?.timer) clearTimeout(retry.timer);
  const wait = INSTALLED_APPS_RETRY_MS[failures - 1];
  if (wait === undefined) {
    // Out of retries: the next focus or Server switch asks again, and a failure then starts the waits over.
    retry = null;
    return;
  }
  const timer = setTimeout(() => {
    if (retry?.timer === timer) retry.timer = null;
    if (useInstalledAppsStore.getState().serverId === serverId) void loadInstalledApps(serverId);
  }, wait);
  retry = { serverId, failures, timer };
}

/** Reads the current Server's App origins (`serverId`: the Server the API client sends now), unless read within `maxAgeMs`. */
export async function loadInstalledApps(serverId: string, { maxAgeMs = 0 }: { maxAgeMs?: number } = {}): Promise<void> {
  if (useInstalledAppsStore.getState().serverId !== serverId) {
    useInstalledAppsStore.setState({ serverId, origins: [], icons: {} });
    if (retry && retry.serverId !== serverId) cancelRetry();
  }
  if (maxAgeMs > 0 && lastRead?.serverId === serverId && Date.now() - lastRead.at < maxAgeMs) return;
  const read = { serverId, at: Date.now() };
  lastRead = read;
  try {
    const { data } = await api.get<{ origins?: unknown; icons?: unknown }>("/integrations/app-origins");
    const origins = Array.isArray(data?.origins) ? data.origins.filter((origin): origin is string => typeof origin === "string") : [];
    const icons = readIcons(data?.icons, origins);
    // A Server switched to meanwhile has its own read.
    if (useInstalledAppsStore.getState().serverId === serverId) useInstalledAppsStore.setState({ origins, icons });
    if (retry?.serverId === serverId) cancelRetry();
  } catch {
    if (lastRead === read) lastRead = null;
    // Tried again shortly (and on the next focus); a newer read for another Server has its own.
    if (useInstalledAppsStore.getState().serverId === serverId) scheduleRetry(serverId);
  }
}

/** Forgets every read (tests). */
export function resetInstalledApps(): void {
  lastRead = null;
  cancelRetry();
  useInstalledAppsStore.setState({ serverId: null, origins: [], icons: {} });
}

/** The icons of the read's own origins, each a string. */
function readIcons(value: unknown, origins: readonly string[]): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  const icons: Record<string, string> = {};
  for (const origin of origins) {
    const icon = (value as Record<string, unknown>)[origin];
    if (typeof icon === "string" && icon) icons[origin] = icon;
  }
  return icons;
}

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** http is an App's only on loopback, and only while Raft itself is served there (a local stack: an unpackaged shell, as parseWebPreviewAppOrigin wants). */
function appTabScheme(url: URL): boolean {
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname) && typeof window !== "undefined" && LOOPBACK_HOSTNAMES.has(window.location.hostname);
}

/**
 * The installed App `href` is a link to, or null: its origin is exactly one of the App origins (no subdomain, no
 * path prefix: on a shared host one App's origin never takes another's pages), https (http on loopback only as
 * above), and no credentials in it. `iconUrl`: the App's registered icon, or null.
 */
export function installedAppFor(
  href: string,
  origins: readonly string[] = useInstalledAppsStore.getState().origins,
  icons: Readonly<Record<string, string>> = useInstalledAppsStore.getState().icons,
): { origin: string; iconUrl: string | null } | null {
  if (origins.length === 0) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.username || url.password || !appTabScheme(url)) return null;
  return origins.includes(url.origin) ? { origin: url.origin, iconUrl: icons[url.origin] ?? null } : null;
}

/**
 * The App origins a content link is classified against (linkRouter classifyLinkTarget's `appOrigins`: an address on
 * one is a Raft App's, which a plain click opens in Raft whatever How web links open says): the Apps installed on
 * this Server (as installedAppFor takes them: https, or http on loopback while Raft is), and the link's own origin
 * where it is a card Raft got for an App (`appLink`: the anchor's `appTabLinkProps`).
 */
export function raftAppOriginsFor(href: string, anchor: Element | null, appLink = anchor?.hasAttribute(APP_TAB_LINK_ATTRIBUTE) ?? false): string[] {
  const origins = useInstalledAppsStore.getState().origins.filter((origin) => {
    try {
      return appTabScheme(new URL(origin));
    } catch {
      return false;
    }
  });
  if (appLink) {
    try {
      origins.push(new URL(href).origin);
    } catch {
      // Not an address: nothing to add, it classifies as unsafe.
    }
  }
  return origins;
}

/**
 * The origin of the App installed on this Server that `href` is a page of, or null: the one link classification
 * (linkRouter classifyLinkTarget's `raft-app` against raftAppOriginsFor, as the link decision reads it;
 * #proj-workspace:#506). For what has no link decision but must still say whether a page is an App's: the identity a
 * page open carries (a New Tab page's recent page, a page tab on the web: pageOpener openOnNewTabPage, pageTabState
 * placePageOpen), a link out of an App to another App (pageLinkOpener), an App page's own menu and address bar.
 */
export function raftAppOriginOf(href: string, raftHostnames: readonly string[] = raftPermalinkHostnames()): string | null {
  if (classifyLinkTarget(href, raftHostnames, raftAppOriginsFor(href, null)) !== "raft-app") return null;
  return new URL(href).origin;
}

/** Whether `href` is a page of an App installed on this Server (raftAppOriginOf), re-rendering when the Apps change. False for null. */
export function useIsRaftAppPage(href: string | null | undefined): boolean {
  const raftHostnames = useRaftPermalinkHostnames();
  // Read for the re-render: raftAppOriginOf takes them from the store.
  useInstalledAppsStore((state) => state.origins);
  return href ? raftAppOriginOf(href, raftHostnames) !== null : false;
}

/** installedAppFor, re-rendering when the origins or their icons change. */
export function useInstalledAppFor(href: string | null | undefined): { origin: string; iconUrl: string | null } | null {
  const origins = useInstalledAppsStore((state) => state.origins);
  const icons = useInstalledAppsStore((state) => state.icons);
  return href ? installedAppFor(href, origins, icons) : null;
}

let followingOnWeb: (() => void) | null = null;

/**
 * Keeps the origins read in a browser (no built-in browser, so WebLinkRouter doesn't read them) while the page tab
 * module is registered (workspace_tabs_v0 on): there an installed App's link must still leave Raft for a new browser
 * tab, never open as a web page tab (pagePlacement), and only these origins tell an App's link from a web page's.
 * Read for the current Server, again on a Server switch and when the window comes back after a while, as WebLinkRouter
 * does in Raft Desktop. Once per page; returns the stop function (tests).
 */
export function followInstalledAppsOnWeb(): () => void {
  if (followingOnWeb) return followingOnWeb;
  const read = (maxAgeMs = 0) => {
    const serverId = useServerStore.getState().current?.id ?? null;
    if (serverId) void loadInstalledApps(serverId, { maxAgeMs });
  };
  read();
  const stopServer = useServerStore.subscribe((state, previous) => {
    if (state.current?.id !== previous.current?.id) read();
  });
  const onFocus = () => read(INSTALLED_APPS_REFRESH_MS);
  window.addEventListener("focus", onFocus);
  const stop = () => {
    stopServer();
    window.removeEventListener("focus", onFocus);
    followingOnWeb = null;
  };
  followingOnWeb = stop;
  return stop;
}
