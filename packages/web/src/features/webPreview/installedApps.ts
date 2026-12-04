import { create } from "zustand";
import api from "../../api/client";

/**
 * The Raft Apps installed on the current Server that the viewer can use, as their origins (GET
 * /integrations/app-origins: enabled, actively installed here, the viewer a member, no account-mode App for a guest;
 * an App's link-preview origin, and its homepage's where its Log in with Raft returns). In Raft Desktop a link to one
 * opens as that App's tab beside the conversation, whatever How web links open says (WebLinkRouter, openAppBeside).
 * Read only there (WebLinkRouter mounts the loader), again on a Server switch, and when the window comes back after a
 * while; nothing survives a reload. A failed read keeps what was there (none, for a new Server).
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

let lastRead: { serverId: string; at: number } | null = null;

/** Reads the current Server's App origins (`serverId`: the Server the API client sends now), unless read within `maxAgeMs`. */
export async function loadInstalledApps(serverId: string, { maxAgeMs = 0 }: { maxAgeMs?: number } = {}): Promise<void> {
  if (useInstalledAppsStore.getState().serverId !== serverId) useInstalledAppsStore.setState({ serverId, origins: [], icons: {} });
  if (maxAgeMs > 0 && lastRead?.serverId === serverId && Date.now() - lastRead.at < maxAgeMs) return;
  const read = { serverId, at: Date.now() };
  lastRead = read;
  try {
    const { data } = await api.get<{ origins?: unknown; icons?: unknown }>("/integrations/app-origins");
    const origins = Array.isArray(data?.origins) ? data.origins.filter((origin): origin is string => typeof origin === "string") : [];
    const icons = readIcons(data?.icons, origins);
    // A Server switched to meanwhile has its own read.
    if (useInstalledAppsStore.getState().serverId === serverId) useInstalledAppsStore.setState({ origins, icons });
  } catch {
    // The next focus asks again.
    if (lastRead === read) lastRead = null;
  }
}

/** Forgets every read (tests). */
export function resetInstalledApps(): void {
  lastRead = null;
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

/** installedAppFor, re-rendering when the origins or their icons change. */
export function useInstalledAppFor(href: string | null | undefined): { origin: string; iconUrl: string | null } | null {
  const origins = useInstalledAppsStore((state) => state.origins);
  const icons = useInstalledAppsStore((state) => state.icons);
  return href ? installedAppFor(href, origins, icons) : null;
}
