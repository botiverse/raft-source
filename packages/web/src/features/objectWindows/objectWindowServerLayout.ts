import { useLayoutEffect } from "react";
import { create } from "zustand";

/**
 * Tracks live mounted `MainLayout` instances and which server each is wired to.
 * Main-window realtime socket listeners (`useMainLayoutRealtimeBridge`) live and
 * tear down with `MainLayout`, so leaving `MainLayout` (e.g. to `/servers`)
 * stops realtime delivery even when `useServerStore.current` has not changed.
 */
const mountedLayouts = new Map<symbol, string | null>();

export const useObjectWindowServerLayoutStore = create<{ liveServerId: string | null }>(() => ({
  liveServerId: null,
}));

function syncLiveServerId(): void {
  let next: string | null = null;
  for (const serverId of mountedLayouts.values()) {
    if (serverId) next = serverId;
  }
  if (useObjectWindowServerLayoutStore.getState().liveServerId !== next) {
    useObjectWindowServerLayoutStore.setState({ liveServerId: next });
  }
}

export function registerObjectWindowServerLayout(serverId: string | null): () => void {
  const token = Symbol("objectWindowServerLayout");
  mountedLayouts.set(token, serverId);
  syncLiveServerId();
  return () => {
    mountedLayouts.delete(token);
    syncLiveServerId();
  };
}

export function useObjectWindowServerLayout(serverId: string | null | undefined): void {
  useLayoutEffect(() => registerObjectWindowServerLayout(serverId ?? null), [serverId]);
}

export function resetObjectWindowServerLayoutForTests(): void {
  mountedLayouts.clear();
  if (useObjectWindowServerLayoutStore.getState().liveServerId !== null) {
    useObjectWindowServerLayoutStore.setState({ liveServerId: null });
  }
}
