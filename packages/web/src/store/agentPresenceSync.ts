// Agent presence visibility and on-demand hydration for surfaces mounted
// outside MainLayout (e.g. standalone `/artifacts/:id`, Desktop object windows,
// mobile WebViews) where `installMainLayoutSocketBridge` is not running.
//
// Two invariants (#proj-workspace:#446):
// 1. Unknown !== offline: `useAgentPresenceKnown` tells a caller whether the
//    store actually holds presence for an agent (directory row, live activity,
//    or external seen-at), so UI surfaces omit the status badge instead of
//    fabricating an offline dot.
// 2. Standalone hydration: when an audience @-mention list opens without a
//    live MainLayout socket bridge, `ensureStandaloneAgentPresence` fetches
//    this server's agent directory + activity snapshot (`GET /api/agents`),
//    reusing `bootLoaderCache` freshness so repeated opens within 30s do not
//    duplicate requests while a failed load retries on the next open.

import { useAgentStore } from "./agentStore";
import { bootListKey, loadedWithin, useServerStore } from "./serverStore";

export const STANDALONE_AGENT_PRESENCE_STALE_MS = 30_000;

let livePresenceHostCount = 0;

/**
 * Mark a live agent-presence host (MainLayout's socketBridge) as mounted.
 * Returns a cleanup that decrements the refcount once.
 */
export function registerLiveAgentPresenceHost(): () => void {
  livePresenceHostCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    livePresenceHostCount = Math.max(0, livePresenceHostCount - 1);
  };
}

/** True while MainLayout's socket bridge is keeping `useAgentStore` hydrated and live. */
export function isLiveAgentPresenceHostActive(): boolean {
  return livePresenceHostCount > 0;
}

/**
 * On surfaces outside MainLayout (standalone Artifact page, Desktop object
 * window, mobile WebView), load this server's agents + activity snapshot when
 * no fresh snapshot has succeeded within `staleMs`. No-op while MainLayout's
 * socket bridge is active or no current server is selected.
 */
export function ensureStandaloneAgentPresence(staleMs = STANDALONE_AGENT_PRESENCE_STALE_MS): boolean {
  if (livePresenceHostCount > 0) return false;
  const { current, serverEpoch } = useServerStore.getState();
  if (!current?.id) return false;
  if (loadedWithin(bootListKey.agents(current.id, serverEpoch), staleMs)) return false;
  void useAgentStore.getState().loadAgents();
  return true;
}

/**
 * Whether `useAgentStore` holds any real presence source for `agentId`
 * (a directory record, a live activity snapshot, or an external last-seen entry).
 * Returns false for unknown agents (standalone page while loading, another
 * server's agent in a joint channel, or a restricted viewer) so callers can
 * omit `<AvatarBadge>` rather than showing a false offline dot.
 */
export function useAgentPresenceKnown(agentId: string | null | undefined): boolean {
  return useAgentStore((state) => {
    if (!agentId) return false;
    return state.agents.some((agent) => agent.id === agentId)
      || state.agentActivities[agentId] !== undefined
      || Object.prototype.hasOwnProperty.call(state.externalSeenAt, agentId);
  });
}
