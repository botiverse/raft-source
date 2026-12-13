import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import api from "../../api/client";
import type { ConnectedAppShareLink } from "../../components/settings/ConnectedAppShareLinks";
import type { OAuthClientRecord } from "./connected-apps/oauthClientRecords";

/**
 * A used share link as its App's own Server reads it (GET …/share-links `usedLinks`, slock #17634): the slug typed
 * when the link was made (never looked up, so never a verified Server name), and whether the App is still installed
 * there from it.
 */
export interface UsedShareLink {
  id: string;
  targetServerSlug: string | null;
  consumedAt: string | null;
  installed: boolean;
  installedAt: string | null;
}

/** What keeps an App from going back to "Only this server", in the server's order. */
export type ServerOnlyBlocker = "installed_elsewhere" | "marketplace" | "pending_requests";

/** The three answers to "Who can install it" (v33 E2 app-ff-share, Q10). */
export type OwnAppInstallTier = "server" | "links" | "marketplace";

/**
 * Where an App built here stands: listed, or with a publish request or review open (the Marketplace path);
 * server_local (only here); else shared by the links it made.
 */
export function ownAppInstallTier(client: Pick<OAuthClientRecord, "appType" | "publishStatus">): OwnAppInstallTier {
  if (client.publishStatus === "published" || client.publishStatus === "unpublish_requested"
    || client.publishStatus === "publish_requested" || client.publishStatus === "in_review") return "marketplace";
  return client.appType === "server_local" ? "server" : "links";
}

/** The 409 codes of POST …/server-only, as `serverOnly.blockedBy` names them. */
const SERVER_ONLY_REFUSALS: Record<string, ServerOnlyBlocker> = {
  APP_INSTALLED_ELSEWHERE: "installed_elsewhere",
  APP_IN_MARKETPLACE: "marketplace",
  APP_REQUESTS_PENDING: "pending_requests",
};

/** The blocker a refused POST …/server-only names, or null for any other failure. */
export function serverOnlyRefusal(err: unknown): ServerOnlyBlocker | null {
  const response = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)?.response;
  if (response?.status !== 409 || typeof response.data?.code !== "string") return null;
  return SERVER_ONLY_REFUSALS[response.data.code] ?? null;
}

const BLOCKERS: readonly ServerOnlyBlocker[] = ["installed_elsewhere", "marketplace", "pending_requests"];

function knownBlockers(raw: unknown): ServerOnlyBlocker[] {
  return Array.isArray(raw) ? raw.filter((value): value is ServerOnlyBlocker => (BLOCKERS as readonly unknown[]).includes(value)) : [];
}

type ShareLinksRead = {
  /** Links not used yet (still able to install). */
  links: ConnectedAppShareLink[];
  usedLinks: UsedShareLink[];
  /** Null from an older server: nothing is known up front. */
  serverOnly: { available: boolean; blockedBy: ServerOnlyBlocker[] } | null;
};

const EMPTY: ShareLinksRead = { links: [], usedLinks: [], serverOnly: null };

/**
 * An App built here's share links for its Sharing tab: the ones waiting to be used, the used ones, and whether it
 * can go back to "Only this server" (GET …/share-links); `reload` after anything that changes them. A 404 (the
 * App isn't this person's to manage) reads as none; another failure goes to `onError`.
 */
export function useOwnAppShareLinks(clientId: string, onError: (message: string) => void, failedMessage: string) {
  const [read, setRead] = useState<ShareLinksRead>(EMPTY);
  // Reads can overlap (made, then revoked at once): only the latest one's answer is kept.
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const { data } = await api.get(`/integrations/clients/${clientId}/share-links`);
      if (mine !== latest.current) return;
      setRead({
        links: Array.isArray(data?.links) ? data.links : [],
        usedLinks: Array.isArray(data?.usedLinks) ? data.usedLinks : [],
        serverOnly: data?.serverOnly && typeof data.serverOnly.available === "boolean"
          // Only the reasons this page has words for (a newer server may add one: then it says "not now").
          ? { available: data.serverOnly.available, blockedBy: knownBlockers(data.serverOnly.blockedBy) }
          : null,
      });
    } catch (err: unknown) {
      if (mine !== latest.current) return;
      const response = (err as { response?: { status?: number; data?: { error?: unknown } } } | null)?.response;
      if (response?.status !== 404) onError(typeof response?.data?.error === "string" ? response.data.error : failedMessage);
      setRead(EMPTY);
    }
  }, [clientId, failedMessage, onError]);
  // Effect Event: read again only when the App changes (its tab is keyed by the App, so this is its first read).
  const loadFirst = useEffectEvent(async () => {
    await reload();
  });
  useEffect(() => {
    void loadFirst();
  }, [clientId]);
  return { ...read, reload };
}
