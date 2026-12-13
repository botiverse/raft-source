import { and, eq, inArray, isNull } from "drizzle-orm";
import { getDb } from "../db";
import { oauthAppLinkPreviews, oauthClientInstalls, oauthClients, serverMembers, servers } from "../db/schema";
import { clientLogoUrl } from "../config/privacyMode";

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
 * What an App has shown about where it lives (the App web-ownership rule, v6, #proj-workspace:#455): its Log in
 * with Raft return URL, and the origin its link-preview registration proved (`/.well-known/raft-link-preview.json`
 * names the App), null while that registration is suspended.
 */
export interface AppOriginProofs {
  returnUrl: string | null;
  verifiedOrigin: string | null;
}

/**
 * The origins an App has proven (scheme, host and port; never a path): the one its domain verification proved, and
 * its return URL's. Nothing else counts. Only the first return URL (`oauth_clients.return_url`): an App's other
 * return URLs (oauth_client_return_urls, oauthClientReturnUrls.ts) only redirect and prove no origin, or one App
 * could claim five origins and push other Apps' into conflict (Tenny, #wg-apps-ux:#48). The homepage is the App's own word and can name a shared host
 * (`https://github.com/org/app`), whose every page would then be the App's; the agent manifest URL only says where
 * the App's actions may call.
 *
 * Interim, until Raft records which return URL a sign-in completed through (a column set at the code exchange, for
 * a later migration window; #proj-workspace:#455): the registered return URL counts. Existing rows show it only
 * indirectly: a person's consumed oauth_access_requests row created since the URL was last set (the code itself is not
 * stored and carries the redirect URI; the issuer only accepts the registered URL; when the URL was set is only in
 * the audit log). Reading that on every app-origins read means scanning each App's every request row and audit event
 * (they are indexed by App only), which a column or a narrower index, both migrations, would avoid.
 */
export function appProvenOrigins(app: AppOriginProofs): string[] {
  const origins = new Set<string>();
  const verified = appTabOrigin(app.verifiedOrigin);
  if (verified) origins.add(verified);
  const callback = appTabOrigin(app.returnUrl);
  if (callback) origins.add(callback);
  return [...origins];
}

/** The origin each of these Apps' link-preview registrations proved, for the Apps that have one in force (not suspended). */
export async function verifiedAppOrigins(appIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(appIds)];
  if (ids.length === 0) return new Map();
  const rows = await getDb().select({ clientId: oauthAppLinkPreviews.clientId, origin: oauthAppLinkPreviews.origin })
    .from(oauthAppLinkPreviews)
    .where(and(inArray(oauthAppLinkPreviews.clientId, ids), isNull(oauthAppLinkPreviews.suspendedAt)));
  return new Map(rows.map((row) => [row.clientId, row.origin]));
}

/**
 * The origins resolveAgentManifest (oauthService.ts) may derive each of these Apps' agent manifest from, for an agent
 * on this Server, in appProvenOrigins' order: an App installed here, the origins it holds here (serverAppOrigins:
 * never one another App here proved too, whose manifest that would be as much as this App's); any other (a
 * Marketplace App not installed here, one whose installation here is suspended), every origin it proved that no App
 * installed here proved.
 */
export async function agentManifestOrigins(serverId: string, apps: ReadonlyArray<{ id: string; returnUrl: string | null }>): Promise<Map<string, string[]>> {
  const here = await serverAppOrigins(serverId);
  const elsewhere = apps.filter((app) => !here.apps.has(app.id));
  const verified = await verifiedAppOrigins(elsewhere.map((app) => app.id));
  const taken = new Set([...here.apps.values()].flatMap((app) => app.provenOrigins));
  return new Map(apps.map((app) => [
    app.id,
    here.apps.get(app.id)?.origins
      ?? appProvenOrigins({ returnUrl: app.returnUrl, verifiedOrigin: verified.get(app.id) ?? null }).filter((origin) => !taken.has(origin)),
  ]));
}

/** One App installed on a Server, as serverAppOrigins answers it. */
export interface ServerAppOrigin {
  id: string;
  name: string;
  logoUrl: string | null;
  /** The App's monochrome rail icon, or null (#proj-apps:#152). */
  monochromeIconUrl: string | null;
  loginMode: "server" | "account";
  /** Only ever an intro link, unless it is the web entry. */
  homepageUrl: string | null;
  /** Every origin the App proved, in appProvenOrigins' order (its verified origin, then its return URL's). */
  provenOrigins: string[];
  /** The proven origins that are the App's on this Server: those no other App installed here proved too. Same order. */
  origins: string[];
  /** The proven origins another App installed here proved too: neither App has them. Same order. */
  conflictedOrigins: string[];
  /** The homepage, where its origin is one of `origins`: the App's page in the Rail, launcher and menus. Else null. */
  webEntry: string | null;
}

export interface ServerAppOrigins {
  /** The Apps installed on the Server, by id. */
  apps: Map<string, ServerAppOrigin>;
  /** Each origin two or more installed Apps proved, with those Apps' ids (sorted), for the App admin page. */
  conflicts: Array<{ origin: string; appIds: string[] }>;
}

/**
 * The one place that says which web origins belong to which App on a Server (the App web-ownership rule, v6): every
 * App installed there, its proven origins (appProvenOrigins), the ones it shares with another App installed there
 * (a conflict: neither gets it, links to it open as plain external links; no guessing by install order or path), and
 * its web entry (its homepage, only where the homepage's origin is one it holds). GET /api/integrations/app-origins,
 * the Rail's Apps (railPlacesService.ts), GET /api/oauth/apps and the agent manifest's origins (agentManifestOrigins)
 * read it.
 *
 * Installed: as registeredApps (appLinkPreviewService.ts) counts a link-preview App, enabled and actively installed
 * on this Server (not suspended), the Server not deleted. A server_local App is installed on its own Server without
 * an installation row (one is made only lazily, for its bot, webhook or outbound permissions:
 * appSourceInstallationService.ts); where that row exists its status decides, as for any App (#proj-workspace:#427).
 * Viewer-independent: who may see an App is usableAppOrigins' business, so a conflict is the same for everyone.
 */
export async function serverAppOrigins(serverId: string): Promise<ServerAppOrigins> {
  const columns = {
    id: oauthClients.id,
    name: oauthClients.name,
    logoUrl: oauthClients.logoUrl,
    monochromeIconUrl: oauthClients.monochromeIconUrl,
    loginMode: oauthClients.loginMode,
    homepageUrl: oauthClients.homepageUrl,
    returnUrl: oauthClients.returnUrl,
    previewOrigin: oauthAppLinkPreviews.origin,
    previewSuspendedAt: oauthAppLinkPreviews.suspendedAt,
  };
  const db = getDb();
  // Two reads, each driven by an index (the installation's Server, the App's Server), rather than one OR across both.
  const [installed, ownLocal] = await Promise.all([
    db.select(columns).from(oauthClients)
      .innerJoin(oauthClientInstalls, and(eq(oauthClientInstalls.clientId, oauthClients.id), eq(oauthClientInstalls.serverId, serverId), eq(oauthClientInstalls.status, "active")))
      .innerJoin(servers, and(eq(servers.id, serverId), isNull(servers.deletedAt)))
      .leftJoin(oauthAppLinkPreviews, eq(oauthAppLinkPreviews.clientId, oauthClients.id))
      .where(eq(oauthClients.enabled, true)),
    db.select(columns).from(oauthClients)
      .leftJoin(oauthClientInstalls, and(eq(oauthClientInstalls.clientId, oauthClients.id), eq(oauthClientInstalls.serverId, serverId)))
      .innerJoin(servers, and(eq(servers.id, serverId), isNull(servers.deletedAt)))
      .leftJoin(oauthAppLinkPreviews, eq(oauthAppLinkPreviews.clientId, oauthClients.id))
      .where(and(
        eq(oauthClients.serverId, serverId), eq(oauthClients.appType, "server_local"), eq(oauthClients.enabled, true),
        isNull(oauthClientInstalls.id),
      )),
  ]);
  const rows = [...installed, ...ownLocal].map((row) => ({
    ...row,
    provenOrigins: appProvenOrigins({ returnUrl: row.returnUrl, verifiedOrigin: row.previewSuspendedAt === null ? row.previewOrigin : null }),
  }));
  const provers = new Map<string, string[]>();
  for (const row of rows) for (const origin of row.provenOrigins) provers.set(origin, [...provers.get(origin) ?? [], row.id]);
  const apps = new Map<string, ServerAppOrigin>();
  for (const row of rows) {
    const origins = row.provenOrigins.filter((origin) => provers.get(origin)!.length === 1);
    const homepageOrigin = appTabOrigin(row.homepageUrl);
    apps.set(row.id, {
      id: row.id,
      name: row.name,
      logoUrl: row.logoUrl ?? null,
      monochromeIconUrl: row.monochromeIconUrl ?? null,
      loginMode: row.loginMode,
      homepageUrl: row.homepageUrl,
      provenOrigins: row.provenOrigins,
      origins,
      conflictedOrigins: row.provenOrigins.filter((origin) => provers.get(origin)!.length > 1),
      webEntry: homepageOrigin && origins.includes(homepageOrigin) ? row.homepageUrl : null,
    });
  }
  const conflicts = [...provers].filter(([, appIds]) => appIds.length > 1)
    .map(([origin, appIds]) => ({ origin, appIds: [...appIds].sort() }))
    .sort((a, b) => a.origin.localeCompare(b.origin));
  return { apps, conflicts };
}

/**
 * serverAppOrigins, for one viewer: the Apps they can use there (a member; no account-mode App for a guest, RFC 079
 * D7, as registeredApps leaves out its link previews), with their role. A conflict counts whoever can see the other
 * App. Not a member: no Apps.
 */
export async function usableAppOrigins(serverId: string, userId: string): Promise<{ viewerRole: string | null; apps: ServerAppOrigin[] }> {
  const [[member], { apps }] = await Promise.all([
    getDb().select({ role: serverMembers.role }).from(serverMembers)
      .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, userId))).limit(1),
    serverAppOrigins(serverId),
  ]);
  if (!member) return { viewerRole: null, apps: [] };
  return {
    viewerRole: member.role,
    apps: [...apps.values()].filter((app) => app.loginMode !== "account" || member.role !== "guest"),
  };
}

/**
 * The origins of the Raft Apps the viewer can use on this Server (usableAppOrigins: each App's own origins, never a
 * conflicted one), for Raft Desktop and the phone app (1.31.0 on): a link to one opens as that App's tab
 * (packages/web features/webPreview/installedApps.ts).
 */
export async function installedAppOrigins(serverId: string, userId: string): Promise<string[]> {
  return (await installedAppTabs(serverId, userId)).origins;
}

/**
 * installedAppOrigins, and the registered icon of the App on each origin (`icons`, origin → the logo URL Raft
 * serves, as clientLogoUrl gives it), for the App's tab in Raft Desktop's browser (#proj-workspace:#420). An origin
 * whose App has no icon has none: its tab keeps the globe. An origin is one App's at most, so no tab shows one App's
 * icon on another's pages.
 */
export async function installedAppTabs(serverId: string, userId: string): Promise<{ origins: string[]; icons: Record<string, string> }> {
  const icons = new Map<string, string | null>();
  for (const app of (await usableAppOrigins(serverId, userId)).apps) {
    const icon = clientLogoUrl(app.logoUrl);
    for (const origin of app.origins) icons.set(origin, icon);
  }
  const origins = [...icons.keys()].sort();
  return { origins, icons: Object.fromEntries(origins.flatMap((origin) => { const icon = icons.get(origin); return icon ? [[origin, icon]] : []; })) };
}
