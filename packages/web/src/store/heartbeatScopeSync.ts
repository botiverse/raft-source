import { HEARTBEAT_SCOPES_MAX_IDS, HEARTBEAT_SCOPES_SET_EVENT } from "@botiverse/raft-shared";

import { visibleScopeIds } from "./heartbeatGate";
import { useMessageStore } from "./messageStore";
import { useThreadStore } from "./threadStore";

export interface HeartbeatScopeReporterSocket {
  connected: boolean;
  emit: (event: string, data?: unknown) => unknown;
  on: (event: string, handler: (...args: unknown[]) => void) => unknown;
  off: (event: string, handler: (...args: unknown[]) => void) => unknown;
}

export interface HeartbeatScopeReporter {
  /** Re-check current visible scopes (including companion object windows) and emit if changed. */
  syncNow: (force?: boolean) => void;
  dispose: () => void;
}

/**
 * Reports this socket's currently visible conversation IDs to the server via
 * `heartbeat:scopes` whenever they change or when the socket reconnects
 * (#proj-frontend:#138).
 */
export function installHeartbeatScopeReporter(
  socket: HeartbeatScopeReporterSocket,
  getCurrentChannelId: () => string | null,
): HeartbeatScopeReporter {
  let lastSentKey: string | null = null;

  const syncNow = (force = false): void => {
    if (!socket.connected) return;
    const channelIds = visibleScopeIds(getCurrentChannelId()).slice(0, HEARTBEAT_SCOPES_MAX_IDS);
    const key = channelIds.join(",");
    if (!force && key === lastSentKey) return;
    lastSentKey = key;
    socket.emit(HEARTBEAT_SCOPES_SET_EVENT, { channelIds });
  };

  const handleConnect = () => syncNow(true);
  socket.on("connect", handleConnect);

  const unsubMessage = useMessageStore.subscribe((state, prev) => {
    if (state.currentChannelId !== prev.currentChannelId) syncNow();
  });
  const unsubThread = useThreadStore.subscribe((state, prev) => {
    if (
      state.openThreadChannelId !== prev.openThreadChannelId
      || state.taskModal?.threadChannelId !== prev.taskModal?.threadChannelId
    ) {
      syncNow();
    }
  });

  if (socket.connected) syncNow(true);

  return {
    syncNow,
    dispose: () => {
      socket.off("connect", handleConnect);
      unsubMessage();
      unsubThread();
    },
  };
}
