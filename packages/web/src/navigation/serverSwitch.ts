/**
 * A switch to another server in this page (the workspace strip, the server
 * switcher, the desktop host's "switch to workspace N"): one entry, so every
 * such switch is timed the same way. `web.view.switch` starts here with
 * `scope = server` (observability/viewSwitchSpan.ts), from the input to the
 * destination's list painted.
 *
 * The server is made current here, at the input, right after the history
 * entry is pushed, instead of in ServerResolver's layout effect after the
 * route's transition render and the commit that tears the old server's page
 * down (about 200 ms on production, before any request for the new server
 * went out). Its loads (members, settings, sidebar order) and the route
 * preload (the conversation and its latest page, preloadServerRoute) then go
 * out with the click. ServerResolver sees the server current before its URL
 * renders and waits for that render (useServerResolverSync).
 *
 * A switch delegated to another desktop server page (host/serverViews) does
 * not come here: that page paints it.
 */
import { beginServerViewSwitch } from "../observability/viewSwitchSpan";
import type { ServerChannelListCache } from "../observability/viewSwitchSpan";
import { getPinnedServerViewId } from "../host/serverViews";
import { useAuthStore } from "../store/authStore";
import { channelsTable } from "../store/localTables";
import { preloadServerRoute } from "../store/preloadServerRoute";
import { useServerStore } from "../store/serverStore";
import { accessTokenSubject } from "../utils/hostAccessTokenSync";

export interface ServerSwitchTarget {
  id: string;
  slug: string;
}

/** The new server's channel list on the device now: what its sidebar can show before GET /channels answers. */
export function serverChannelListCache(serverId: string): ServerChannelListCache {
  try {
    const { user, accessToken } = useAuthStore.getState();
    const userId = user?.id ?? accessTokenSubject(accessToken);
    if (!userId) return "empty";
    const scope = { userId, serverId };
    const freshness = channelsTable.freshness(scope);
    return freshness !== "empty" && channelsTable.list(scope).length === 0 ? "empty" : freshness;
  } catch {
    return "empty";
  }
}

/** Navigate to `path` on `server` (its place, from placeFor), timing the switch from the input being dispatched. */
export function navigateToServerInPlace(
  server: ServerSwitchTarget,
  path: string,
  navigate: (path: string, options?: { replace?: boolean }) => void,
  options?: { replace?: boolean },
): void {
  beginServerViewSwitch(path, { id: server.id, channelListCache: serverChannelListCache(server.id) });
  navigate(path, options);
  adoptServerAtNavigation(server.id, path);
}

/**
 * Make the server of a navigation just pushed current now, as ServerResolver
 * would once the route rendered (adoptServerInPlace), with the same route
 * preload. Only a server in the list (the one ServerResolver resolves the
 * slug to), not on a secondary desktop server page, and only once the
 * history entry is the path (a navigation that did not happen changes
 * nothing).
 */
export function adoptServerAtNavigation(serverId: string, path: string): void {
  try {
    if (getPinnedServerViewId() !== null) return;
    const { servers, current, loading, setCurrent } = useServerStore.getState();
    if (loading || current?.id === serverId) return;
    const server = servers.find((candidate) => candidate.id === serverId);
    if (!server) return;
    const url = new URL(path, "http://raft.invalid");
    if (typeof window === "undefined" || window.location.pathname !== url.pathname) return;
    setCurrent(server);
    preloadServerRoute(url.pathname, url.search, useAuthStore.getState().user?.id ?? null);
  } catch {
    // ServerResolver makes it current when the route renders, as before.
  }
}
