import { create } from "zustand";
import type { NotificationEntry } from "./useSystemNotifications";

export const EMPTY_LIVE_NOTIFICATIONS: NotificationEntry[] = [];

interface LiveNotificationsState {
  byInstance: Record<string, NotificationEntry[]>;
  setEntries: (instanceId: string, entries: NotificationEntry[]) => void;
  clearEntries: (instanceId: string) => void;
}

/**
 * Tiny shared store connecting the lazy-loaded `LiveNotificationSources`
 * collector with `NotificationTrigger` without remounting the Bell button or
 * passing a state setter down into an effect.
 */
export const useLiveNotificationsStore = create<LiveNotificationsState>((set) => ({
  byInstance: {},
  setEntries: (instanceId, entries) =>
    set((state) => (
      state.byInstance[instanceId] === entries
        ? state
        : { byInstance: { ...state.byInstance, [instanceId]: entries } }
    )),
  clearEntries: (instanceId) =>
    set((state) => {
      if (!(instanceId in state.byInstance)) return state;
      const next = { ...state.byInstance };
      delete next[instanceId];
      return { byInstance: next };
    }),
}));
