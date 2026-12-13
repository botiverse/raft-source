import { useEffect } from "react";
import { hasServerCapability } from "@botiverse/raft-shared";
import { artifactPermalinkTargetOf } from "../apps/artifacts";
import { hasChatSurfaces } from "../embed";
import { placeFor } from "../hooks/placeMemory";
import { getServerViewsBridge } from "../host/serverViews";
import { seedMessageBodyFontSizeFromProfile } from "../store/appearanceStore";
import { reconcileIncomingAccountId } from "../store/authCrossTabSync";
import { useAuthStore } from "../store/authStore";
import type { User } from "../store/authStore";
import { loadClientConfig } from "../store/clientConfig";
import { preloadServerRoute } from "../store/preloadServerRoute";
import { requestServerListEarly, useServerStore } from "../store/serverStore";
import type { Server } from "../store/serverStore";
import { requiresAccountProfileSetup } from "../utils/accountProfileSetup";
import { nextAuthRestoreState } from "../utils/authRestoreMachine";
import { accessTokenSubject, isAccessTokenExpired } from "../utils/hostAccessTokenSync";
import { serverSlugOfPath } from "../utils/serverSlugOfPath";
import type { ServerUnreadSummary } from "../utils/serverUnreadSummary";
import { markBootMilestone } from "./bootTiming";
import { afterFirstScreen } from "./deferredUi";
import { __resetLocalTablesHydrationForTest } from "./localTablesReadiness";
import { bootRequestsServerListEarly, isAuthHandoffPage } from "./serverFrame";

let hydratedFromSnapshot = false;

/**
 * Hydrate `authStore` and `serverStore` synchronously from main-process memory
 * when booting a secondary server view with an active snapshot. Returns true
 * when both stores hydrated for the pinned server so first-screen boot can
 * skip `/auth/me` and `/servers` waits and kick off critical route preloads
 * immediately while deferring `/members` and `/settings` until after first paint.
 */
export function tryHydrateServerViewFromBootstrapSnapshot(
  location?: Pick<Location, "pathname" | "search">,
): boolean {
  if (hydratedFromSnapshot) return true;
  const views = getServerViewsBridge();
  if (!views?.serverId || !views.hasBootstrapSnapshot || !views.getBootstrapSnapshot) {
    return false;
  }
  const snapshot = views.getBootstrapSnapshot();
  if (
    !snapshot
    || typeof snapshot.tokenSubject !== "string"
    || !snapshot.user
    || typeof snapshot.user !== "object"
    || !Array.isArray(snapshot.servers)
  ) {
    return false;
  }
  const servers = snapshot.servers as readonly Server[];
  if (!servers.some((server) => server?.id === views.serverId)) {
    return false;
  }

  const authState = useAuthStore.getState();
  if (authState.user !== null || authState.initialized) return false;
  const { accessToken, refreshToken } = authState;
  if (!accessToken || !refreshToken) return false;
  if (isAccessTokenExpired(accessToken, Date.now())) return false;
  const sub = accessTokenSubject(accessToken);
  const user = snapshot.user as User;
  if (!sub || sub !== snapshot.tokenSubject || !user?.id || user.id !== sub) return false;
  if (!user.emailVerified || requiresAccountProfileSetup(user)) return false;

  const pinned = useServerStore.getState().hydrateFromServerViewSnapshot(
    servers,
    snapshot.serverUnreadCounts as Readonly<Record<string, ServerUnreadSummary>> | undefined,
    views.serverId,
    { deferSecondaryLoads: true },
  );
  if (!pinned) return false;

  seedMessageBodyFontSizeFromProfile(user.preferredMessageBodyFontSize);
  reconcileIncomingAccountId(authState, user.id);
  useAuthStore.setState({
    user,
    initialized: true,
    loading: false,
    restoreUnreachable: false,
    restoreRefusal: null,
    restoreState: nextAuthRestoreState(authState.restoreState, { type: "RESTORE_SUCCEEDED" }),
  });
  markBootMilestone("auth");
  hydratedFromSnapshot = true;

  const loc = location ?? (typeof window !== "undefined" ? window.location : undefined);
  if (loc) {
    let targetPathname = loc.pathname;
    let targetSearch = loc.search;
    if (!serverSlugOfPath(targetPathname)) {
      try {
        const parsed = new URL(placeFor(pinned.slug), "https://raft.invalid");
        targetPathname = parsed.pathname;
        targetSearch = parsed.search;
      } catch {
        targetPathname = `/s/${pinned.slug}`;
        targetSearch = "";
      }
    }
    if (hasChatSurfaces()) {
      preloadServerRoute(targetPathname, targetSearch, user.id);
    }
    if (/^\/s\/[^/]+\/members(?:\/|$)/.test(targetPathname)) {
      void useServerStore.getState().loadMembers();
    }
    if (/^\/s\/[^/]+\/settings(?:\/|$)/.test(targetPathname) && hasServerCapability(pinned.role, "viewServerSettings")) {
      void useServerStore.getState().loadSettings();
    }
  }
  return true;
}

export function wasServerViewHydratedFromSnapshot(): boolean {
  return hydratedFromSnapshot;
}

export function __resetServerViewBootstrapForTest(): void {
  hydratedFromSnapshot = false;
  __resetLocalTablesHydrationForTest();
}

export function useAppShellBootstrap(params: {
  loadUser: () => Promise<void>;
  authenticatedUserId: string | null;
  userEmailVerified: boolean | null;
  profileSetupRequired: boolean;
  deferServerBootstrap: boolean;
  loadServers: (options?: { fresh?: boolean; listOnly?: boolean }) => Promise<void>;
  serversCount: number;
  loadServerUnreadSummary: (options?: { force?: boolean }) => Promise<void>;
}): void {
  const {
    loadUser,
    authenticatedUserId,
    userEmailVerified,
    profileSetupRequired,
    deferServerBootstrap,
    loadServers,
    serversCount,
    loadServerUnreadSummary,
  } = params;

  useEffect(() => {
    if (wasServerViewHydratedFromSnapshot()) {
      afterFirstScreen(() => {
        void loadUser();
        void loadClientConfig();
      }, "server-view:bootstrap-auth");
      return;
    }
    void loadUser();
    void loadClientConfig();
    if (bootRequestsServerListEarly(window.location)
      || (!isAuthHandoffPage(window.location) && artifactPermalinkTargetOf(window.location.pathname) !== null)) {
      requestServerListEarly();
    }
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- boot only: the first location decides
  }, [loadUser]);

  useEffect(() => {
    if (!authenticatedUserId || profileSetupRequired || deferServerBootstrap) return;
    if (wasServerViewHydratedFromSnapshot()) {
      afterFirstScreen(() => {
        void loadServers({ listOnly: true });
        const state = useServerStore.getState();
        const current = state.current;
        if (current) {
          if (state.members.length === 0) void state.loadMembers();
          if (!state.settings && hasServerCapability(current.role, "viewServerSettings")) void state.loadSettings();
        }
      }, "server-view:bootstrap-servers");
      return;
    }
    void loadServers();
  }, [authenticatedUserId, userEmailVerified, profileSetupRequired, deferServerBootstrap, loadServers]);

  useEffect(() => {
    if (!authenticatedUserId || serversCount === 0 || deferServerBootstrap) return;
    if (wasServerViewHydratedFromSnapshot()) {
      afterFirstScreen(() => {
        void loadServerUnreadSummary();
      }, "server-view:bootstrap-unreads");
      return;
    }
    void loadServerUnreadSummary();
  }, [authenticatedUserId, serversCount, deferServerBootstrap, loadServerUnreadSummary]);
}
