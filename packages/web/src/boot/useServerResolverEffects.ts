import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { IntlShape } from "react-intl";
import { UNSAFE_NavigationContext as NavigationContext, matchPath, useNavigate } from "react-router-dom";
import type { Location, NavigateFunction } from "react-router-dom";
import api from "../api/client";
import { artifactLinkLeaveServer } from "../apps/artifacts";
import { showToast } from "../components/toastBridge";
import { isHostShell } from "../embed";
import { placeFor } from "../hooks/placeMemory";
import {
  activateServerView,
  getPinnedServerViewId,
  resolveViewOwnServer,
  shouldActivateServerView,
  switchOrNavigateServer,
} from "../host/serverViews";
import { useAuthStore } from "../store/authStore";
import { useChannelStore } from "../store/channelStore";
import { preloadServerRoute } from "../store/preloadServerRoute";
import { serverPersistence } from "../store/serverPersistenceRegistry";
import { useServerStore } from "../store/serverStore";
import type { Server } from "../store/serverStore";
import {
  genericAppDocumentTitle,
  getServerRouteDocumentTitle,
  hostShellFallbackDocumentTitle,
  useBrowserDocumentTitle,
  useServerPageDocumentLabelValue,
} from "../utils/browserDocumentTitle";
import { jointInviteAcceptErrorMessage } from "../utils/jointChannelLimit";

export function useServerResolverDocumentTitle({
  pathname,
  server,
  agentLabel,
  machineLabel,
  channelLabel,
  threadChannelLabel,
  formatMessage,
}: {
  pathname: string;
  server: Server | null | undefined;
  agentLabel: string | null | undefined;
  machineLabel: string | null | undefined;
  channelLabel: string | null | undefined;
  threadChannelLabel: string | null | undefined;
  formatMessage: IntlShape["formatMessage"];
}): void {
  const routeServerName = server?.name;
  const routeServerSlug = server?.slug;
  const pageTitleLabel = useServerPageDocumentLabelValue();
  const hostShell = isHostShell();
  const titleFallbacks = useMemo(() => ({
    agent: formatMessage({ id: "title.agentFallback" }),
    computer: formatMessage({ id: "title.computerFallback" }),
    computers: formatMessage({ id: "title.computers" }),
    apps: formatMessage({ id: "apps.page.title" }),
  }), [formatMessage]);
  const routeDocumentTitle = useMemo(
    () =>
      routeServerName !== undefined && routeServerSlug
        ? getServerRouteDocumentTitle(
            pathname,
            { name: routeServerName, slug: routeServerSlug },
            {
              pageLabel: pageTitleLabel,
              agentLabel,
              machineLabel,
              channelLabel,
              threadChannelLabel,
            },
            hostShell,
            titleFallbacks,
          )
        : hostShell
          ? hostShellFallbackDocumentTitle(titleFallbacks)
          : genericAppDocumentTitle(),
    [agentLabel, channelLabel, hostShell, machineLabel, pageTitleLabel, pathname, routeServerName, routeServerSlug, threadChannelLabel, titleFallbacks],
  );
  useBrowserDocumentTitle(routeDocumentTitle);
}

export function useJointChannelInviteAccept({
  search,
  pathname,
  server,
  current,
  navigate,
  toChannel,
  formatMessage,
}: {
  search: string;
  pathname: string;
  server: Server | null | undefined;
  current: Server | null;
  navigate: NavigateFunction;
  toChannel: (channelId: string) => void;
  formatMessage: IntlShape["formatMessage"];
}): void {
  const jointInviteId = useMemo(() => {
    const params = new URLSearchParams(search);
    return params.get("jointInvite");
  }, [search]);
  const jointInviteAcceptingRef = useRef<string | null>(null);

  useEffect(() => {
    if (!jointInviteId || !server || !current || current.id !== server.id) return;
    if (jointInviteAcceptingRef.current === jointInviteId) return;

    jointInviteAcceptingRef.current = jointInviteId;
    api.post(`/channels/joint-invites/${encodeURIComponent(jointInviteId)}/accept`)
      .then(async ({ data }) => {
        const channelId = typeof data?.id === "string" ? data.id : null;
        if (channelId) {
          await useChannelStore.getState().ensureChannel(channelId);
          toChannel(channelId);
          return;
        }
        const params = new URLSearchParams(search);
        params.delete("jointInvite");
        const query = params.toString();
        navigate(`${pathname}${query ? `?${query}` : ""}`, { replace: true });
      })
      .catch((err) => {
        jointInviteAcceptingRef.current = null;
        console.error("Failed to accept joint channel invite", err);
        showToast({ title: jointInviteAcceptErrorMessage(err, formatMessage), type: "error" });
      });
  }, [current, formatMessage, jointInviteId, navigate, pathname, search, server, toChannel]);
}

/** ServerSelector pick → make it current and open its place (or delegate to its desktop server view). */
export function useOpenSelectedServer(replace: boolean) {
  const setCurrent = useServerStore((s) => s.setCurrent);
  const navigate = useNavigate();
  const returnToOwnServer = useCallback(() => {
    const { servers, current } = useServerStore.getState();
    const own = resolveViewOwnServer(servers, current);
    if (own) navigate(placeFor(own.slug), { replace: true });
  }, [navigate]);
  const onSelect = useCallback((server: Server) => {
    const { servers, current } = useServerStore.getState();
    const own = resolveViewOwnServer(servers, current);
    switchOrNavigateServer({
      server,
      currentServerId: own?.id ?? null,
      navigateInPlace: () => {
        setCurrent(server);
        navigate(placeFor(server.slug), { replace });
      },
      onDelegated: returnToOwnServer,
    });
  }, [navigate, replace, returnToOwnServer, setCurrent]);
  return { onSelect, onDelegatedCreate: returnToOwnServer };
}

function adoptServerInPlace(server: Server, applyCurrent: (server: Server) => void): void {
  applyCurrent(server);
  preloadServerRoute(window.location.pathname, window.location.search, useAuthStore.getState().user?.id ?? null);
}

/** Syncs `ServerResolver`'s URL server into `useServerStore.current` or delegates cross-server routes to `serverViews`. */
export function useServerResolverSync({
  loading,
  serverSlug,
  server,
  servers,
  current,
  location,
  navigate,
  setCurrent: applyCurrent,
}: {
  loading: boolean;
  serverSlug: string | undefined;
  server: Server | undefined;
  servers: Server[];
  current: Server | null;
  location: Location;
  navigate: NavigateFunction;
  setCurrent: (server: Server) => void;
}): void {
  const lastOwnUrlRef = useRef<string | null>(null);
  const { navigator } = useContext(NavigationContext);
  useLayoutEffect(() => {
    if (loading || !serverSlug || !server) return;
    // This render is of a URL the router has already left (it renders the new
    // one in a transition): whatever was decided at the input stands, and the
    // new URL's render follows. Making this URL's server current here would
    // undo it:
    // - a switch made the server being navigated to current at the click
    //   (navigation/serverSwitch.ts);
    // - setup's Switch server cleared the current server on its way to
    //   /servers (SetupSessionFooter). Re-adopting the server being left made
    //   the picker treat it as this page's own, so on Raft Desktop with one
    //   page per server the pick was handed to another page and this one went
    //   back to the setup step it had just left.
    // The router's own history, as DefaultRoute reads it (MemoryRouter too),
    // matched the way the route itself matches (case-insensitive, decoded),
    // so a URL this route renders is never mistaken for one it has left.
    const live = (navigator as { location?: { pathname?: string } }).location?.pathname;
    if (live !== undefined && matchPath("/s/:serverSlug/*", live)?.params.serverSlug !== serverSlug) return;
    const pinnedId = getPinnedServerViewId();
    const needsSwitch = pinnedId !== null ? server.id !== pinnedId : server.id !== current?.id;
    if (!needsSwitch) {
      if (current?.id !== server.id) {
        adoptServerInPlace(server, applyCurrent);
      }
      lastOwnUrlRef.current = `${location.pathname}${location.search}${location.hash}`;
      return;
    }
    if (shouldActivateServerView(server.id, current?.id ?? null)) {
      let cancelled = false;
      const route = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      const stay = resolveViewOwnServer(servers, current);
      const fallbackUrl = lastOwnUrlRef.current ?? (stay ? placeFor(stay.slug) : "/");
      void activateServerView(server, route).then((handled) => {
        if (cancelled) return;
        if (handled || pinnedId !== null) {
          navigate(fallbackUrl, { replace: true });
          return;
        }
        adoptServerInPlace(server, applyCurrent);
      });
      return () => {
        cancelled = true;
      };
    }
    adoptServerInPlace(server, applyCurrent);
  }, [serverSlug, server, servers, loading, current, location.pathname, location.search, location.hash, navigate, navigator, applyCurrent]);
}

function serverListSettled(): Promise<void> {
  return new Promise((resolve) => {
    if (!useServerStore.getState().loading) return resolve();
    const stop = useServerStore.subscribe((state) => {
      if (state.loading) return;
      stop();
      resolve();
    });
  });
}

export function useArtifactPermalinkServerCallbacks(navigate: NavigateFunction) {
  const leave = useCallback(() => {
    void serverListSettled().then(() => {
      const slug = artifactLinkLeaveServer(useServerStore.getState().servers, serverPersistence.readLastServerSlug());
      navigate(slug ? placeFor(slug) : "/", { replace: true });
    });
  }, [navigate]);

  const enterServer = useCallback(async ({ serverId }: { serverId: string }) => {
    const pinnedId = getPinnedServerViewId();
    if (useServerStore.getState().current?.id === serverId && (pinnedId === null || pinnedId === serverId)) return true;
    await serverListSettled();
    const state = useServerStore.getState();
    const server = state.servers.find((candidate) => candidate.id === serverId);
    if (!server) return false;
    const own = resolveViewOwnServer(state.servers, state.current);
    if (shouldActivateServerView(server.id, own?.id ?? null)) {
      const route = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      const handled = await activateServerView(server, route);
      if (handled || pinnedId !== null) {
        if (own) navigate(placeFor(own.slug), { replace: true });
        return false;
      }
    }
    if (state.current?.id !== server.id) state.setCurrent(server);
    return true;
  }, [navigate]);

  const locateFrom = useCallback(async () => {
    await serverListSettled();
    const { servers, current } = useServerStore.getState();
    const lastSlug = serverPersistence.readLastServerSlug();
    const from = (current ? servers.find((server) => server.id === current.id) : undefined)
      ?? (lastSlug ? servers.find((server) => server.slug === lastSlug) : undefined)
      ?? servers[0];
    return from ? { id: from.id, slug: from.slug } : null;
  }, []);

  const enterLocated = useCallback((serverSlug: string) => {
    const state = useServerStore.getState();
    const server = state.servers.find((candidate) => candidate.slug === serverSlug);
    if (!server) return null;
    const own = resolveViewOwnServer(state.servers, state.current);
    if (shouldActivateServerView(server.id, own?.id ?? null)) {
      const route = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      void activateServerView(server, route).then((handled) => {
        if ((handled || getPinnedServerViewId() !== null) && own) {
          navigate(placeFor(own.slug), { replace: true });
        }
      });
      return null;
    }
    if (state.current?.id !== server.id) state.setCurrent(server);
    return { slug: server.slug, name: server.name };
  }, [navigate]);

  return { leave, enterServer, locateFrom, enterLocated };
}
