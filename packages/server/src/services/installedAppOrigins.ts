import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "../db";
import { oauthAppLinkPreviews, oauthClientInstalls, oauthClients, serverMembers, servers } from "../db/schema";
import { clientLogoUrl } from "../config/privacyMode";
import { notGuestOfAccountModeApp } from "./appLinkPreviewService";

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The origin of `url` where a Raft App's tab may be on it: https, or http on loopback (an App under development). */
export function appTabOrigin(url: string | null | undefined): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!parsed.hostname) return null;
  if (parsed.protocol === "https:") return parsed.origin;
  return parsed.protocol === "http:" && LOOPBACK_HOSTNAMES.has(parsed.hostname) ? parsed.origin : null;
}

/**
 * The Raft Apps installed on this Server that the viewer can use, one row each: as registeredApps
 * (appLinkPreviewService.ts) counts a link-preview App, enabled, actively installed on this Server (not suspended),
 * the Server not deleted, the viewer a member, and not an account-mode App for a guest (RFC 079 D7). A server_local
 * App is usable on its own Server without an installation row (one is made only lazily, for its bot, webhook or
 * outbound permissions: appSourceInstallationService.ts); where that row exists its status decides, as for any App
 * (#proj-workspace:#427: Notes, an internal App, was missing from More places). Read by
 * installedAppOrigins (Raft Desktop's App tabs) and the person's places (railPlacesService.ts, which also wants a
 * homepage and a non-guest viewer).
 */
export async function usableInstalledApps(serverId: string, userId: string) {
  const columns = {
    id: oauthClients.id,
    name: oauthClients.name,
    logoUrl: oauthClients.logoUrl,
    homepageUrl: oauthClients.homepageUrl,
    returnUrl: oauthClients.returnUrl,
    previewOrigin: oauthAppLinkPreviews.origin,
    previewSuspendedAt: oauthAppLinkPreviews.suspendedAt,
    viewerRole: serverMembers.role,
  };
  const db = getDb();
  // Two reads, each driven by an index (the installation's Server, the App's Server), rather than one OR across both.
  const [installed, ownLocal] = await Promise.all([
    db.select(columns).from(oauthClients)
      .innerJoin(oauthClientInstalls, and(eq(oauthClientInstalls.clientId, oauthClients.id), eq(oauthClientInstalls.serverId, serverId), eq(oauthClientInstalls.status, "active")))
      .innerJoin(servers, and(eq(servers.id, serverId), isNull(servers.deletedAt)))
      .innerJoin(serverMembers, and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)))
      .leftJoin(oauthAppLinkPreviews, eq(oauthAppLinkPreviews.clientId, oauthClients.id))
      .where(and(eq(oauthClients.enabled, true), notGuestOfAccountModeApp())),
    db.select(columns).from(oauthClients)
      .leftJoin(oauthClientInstalls, and(eq(oauthClientInstalls.clientId, oauthClients.id), eq(oauthClientInstalls.serverId, serverId)))
      .innerJoin(servers, and(eq(servers.id, serverId), isNull(servers.deletedAt)))
      .innerJoin(serverMembers, and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId)))
      .leftJoin(oauthAppLinkPreviews, eq(oauthAppLinkPreviews.clientId, oauthClients.id))
      .where(and(
        eq(oauthClients.serverId, serverId), eq(oauthClients.appType, "server_local"), eq(oauthClients.enabled, true),
        isNull(oauthClientInstalls.id), notGuestOfAccountModeApp(),
      )),
  ]);
  return [...installed, ...ownLocal];
}

/**
 * The origins of the Raft Apps the viewer can use on this Server (usableInstalledApps), for Raft Desktop: a link to
 * one opens as that App's tab beside the conversation (packages/web features/webPreview/installedApps.ts).
 *
 * An App's origins: its link-preview registration's (proven to be the App's, and not suspended), and its homepage's
 * where that is also where its Log in with Raft returns (its return URL's origin) or its registration's. A homepage
 * alone is the App's own word and can name a shared host (`https://github.com/org/app`), whose every page would then
 * open as the App.
 */
export async function installedAppOrigins(serverId: string, userId: string): Promise<string[]> {
  return (await installedAppTabs(serverId, userId)).origins;
}

/**
 * installedAppOrigins, and the registered icon of the App on each origin (`icons`, origin → the logo URL Raft
 * serves, as clientLogoUrl gives it), for the App's tab in Raft Desktop's browser (#proj-workspace:#420). An origin
 * whose App has no icon, or that two Apps with different icons claim, has none: its tab keeps the globe rather than
 * show one App's icon on the other's pages.
 */
export async function installedAppTabs(serverId: string, userId: string): Promise<{ origins: string[]; icons: Record<string, string> }> {
  const rows = await usableInstalledApps(serverId, userId);
  const icons = new Map<string, string | null>();
  for (const row of rows) {
    const origins = new Set<string>();
    const registered = row.previewSuspendedAt === null ? appTabOrigin(row.previewOrigin) : null;
    if (registered) origins.add(registered);
    const homepage = appTabOrigin(row.homepageUrl);
    if (homepage && (homepage === appTabOrigin(row.returnUrl) || homepage === registered)) origins.add(homepage);
    const icon = clientLogoUrl(row.logoUrl ?? null);
    for (const origin of origins) icons.set(origin, icons.has(origin) && icons.get(origin) !== icon ? null : icon);
  }
  const origins = [...icons.keys()].sort();
  return { origins, icons: Object.fromEntries(origins.flatMap((origin) => { const icon = icons.get(origin); return icon ? [[origin, icon]] : []; })) };
}
