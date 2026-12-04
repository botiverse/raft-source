import { useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";

import { useServerStore } from "../../store/serverStore";
import { resolveViewOwnServer, switchOrNavigateServer } from "../../host/serverViews";
import { takeObjectWindowNavigationIntent } from "./objectWindowLinkRouting";
import { useObjectWindowServerLayoutStore } from "./objectWindowServerLayout";
import { objectWindowServerOf } from "./objectWindowStore";
import type { ObjectWindowServer } from "./objectWindowStore";
import { focusMainWindowWithoutViewRaise } from "./raiseMainWindow";

export interface ObjectWindowServerState {
  isOtherServer: boolean;
  serverName: string;
  canSwitch: boolean;
  switchToServer: () => void;
}

export interface ResolvedObjectWindowMainServer {
  owner: ObjectWindowServer | null;
  accessible: boolean;
  server: ObjectWindowServer | null;
}

/** True while no server owns this window, or its owning server currently has a live mounted `MainLayout`. */
export function isObjectWindowServerLive(server: ObjectWindowServer | null): boolean {
  if (!server) return true;
  return useObjectWindowServerLayoutStore.getState().liveServerId === server.id
    && useServerStore.getState().current?.id === server.id;
}

/**
 * Shared owning-server status and "Switch to {server}" navigation for any
 * object window kind (Chat and Artifact): stays away-marked when main switches
 * servers OR leaves `MainLayout` (e.g. `/servers`), hides the switch action if
 * the reader is no longer in that server, and keeps the object window above
 * main when navigating back.
 */
export function useObjectWindowServer(server: ObjectWindowServer | null): ObjectWindowServerState {
  const navigate = useNavigate();
  const currentServer = useServerStore((s) => s.current);
  const servers = useServerStore((s) => s.servers);
  const liveServerId = useObjectWindowServerLayoutStore((s) => s.liveServerId);

  const liveOwner = useMemo(
    () => (server ? servers.find((candidate) => candidate.id === server.id) ?? null : null),
    [server, servers],
  );
  const isOtherServer = Boolean(
    server && (liveServerId !== server.id || currentServer?.id !== server.id),
  );
  const serverName = liveOwner?.name ?? server?.name ?? currentServer?.name ?? "";
  const serverSlug = liveOwner?.slug ?? server?.slug ?? null;
  const canSwitch = Boolean(serverSlug && (servers.length === 0 || liveOwner !== null));

  const serverId = liveOwner?.id ?? server?.id ?? null;
  const switchToServer = useCallback(() => {
    if (!serverSlug || !canSwitch) return;
    const navigateInPlace = () => {
      takeObjectWindowNavigationIntent();
      void navigate(`/s/${encodeURIComponent(serverSlug)}`);
    };
    if (serverId) {
      const own = resolveViewOwnServer(servers, currentServer);
      switchOrNavigateServer({
        server: { id: serverId, slug: serverSlug },
        currentServerId: own?.id ?? null,
        navigateInPlace,
        onDelegated: () => {
          takeObjectWindowNavigationIntent();
          focusMainWindowWithoutViewRaise();
        },
      });
      return;
    }
    navigateInPlace();
  }, [canSwitch, currentServer, navigate, serverId, serverSlug, servers]);

  return { isOtherServer, serverName, canSwitch, switchToServer };
}

/**
 * Resolves the target server when `openInMain` runs for an object window: if
 * the reader has since left its owning server, `accessible` is `false` and both
 * Chat and Artifact windows close/raise main without navigating to `/s/<slug>/…`.
 */
export function resolveObjectWindowMainServer(payload: unknown): ResolvedObjectWindowMainServer {
  const owner = objectWindowServerOf(payload);
  const { current, servers } = useServerStore.getState();
  if (!owner) {
    return {
      owner: null,
      accessible: true,
      server: current ? { id: current.id, name: current.name, slug: current.slug } : null,
    };
  }
  const live = servers.find((candidate) => candidate.id === owner.id) ?? null;
  if (live) {
    return {
      owner,
      accessible: true,
      server: { id: live.id, name: live.name, slug: live.slug },
    };
  }
  if (servers.length === 0) {
    return { owner, accessible: true, server: owner };
  }
  return { owner, accessible: false, server: null };
}
