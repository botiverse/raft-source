import { placeFor } from "../hooks/placeMemory";
import { getPinnedServerViewId } from "../host/serverViews";
import type { Server } from "../store/serverStore";
import { serverPersistence } from "../store/serverPersistenceRegistry";
import { serverEntryPath } from "../utils/changePasswordNavigation";
import { dataExportLandingPath } from "../utils/dataExportLink";
import { serverSlugOfPath } from "../utils/serverSlugOfPath";
import { ssoTestLandingPath } from "../utils/ssoSignIn";

export interface ConfirmedRootRedirect {
  path: string;
  server: Server | null;
}

/**
 * Resolves the post-auth root (`/`) redirect destination strictly from the
 * network-confirmed server list. Returns null when the server list is still
 * loading, the picker was explicitly requested, or no remembered server exists.
 */
export function resolveConfirmedRootRedirect({
  loading,
  showServerSelector,
  servers,
  search,
  changePasswordIntent,
}: {
  loading: boolean;
  showServerSelector: boolean;
  servers: readonly Server[];
  search: string;
  changePasswordIntent: boolean;
}): ConfirmedRootRedirect | null {
  if (loading) return null;
  const pinnedId = getPinnedServerViewId();
  if (pinnedId !== null) {
    const pinnedServer = servers.find((s) => s.id === pinnedId) ?? null;
    if (!pinnedServer) return null;
    return {
      path: serverEntryPath({
        serverSlug: pinnedServer.slug,
        place: placeFor(pinnedServer.slug),
        changePasswordIntent,
      }),
      server: pinnedServer,
    };
  }
  if (showServerSelector) return null;
  const lastSlug = serverPersistence.readLastServerSlug();
  const settingsLanding = ssoTestLandingPath(search, servers) ?? dataExportLandingPath(search, servers, lastSlug);
  if (settingsLanding) {
    const slug = serverSlugOfPath(settingsLanding);
    return {
      path: settingsLanding,
      server: slug ? servers.find((s) => s.slug === slug) ?? null : null,
    };
  }
  const lastServer = lastSlug ? servers.find((s) => s.slug === lastSlug) ?? null : null;
  if (!lastServer) return null;
  return {
    path: serverEntryPath({
      serverSlug: lastServer.slug,
      place: placeFor(lastServer.slug),
      changePasswordIntent,
    }),
    server: lastServer,
  };
}
