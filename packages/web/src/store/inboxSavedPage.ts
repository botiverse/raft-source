import type { StoreApi } from "zustand";
import type { InboxState } from "./inboxStore";
import { activityRowsToSave, saveLastCounts } from "./lastCounts";
import { getCurrentPrincipalId } from "./principalRuntime";

// Task #164 / #578: the Activity first page saved for a later boot or a server
// switch (store/lastCounts.ts) follows the accepted window, the reads made here
// included, not only the reset answers: otherwise switching away and back
// shows the rows as the last answer had them, unread.

/** The server whose accepted window is a clean first page of the plain All list; null: stale, or another list. */
let pageServerId: string | null = null;

function savePage(state: InboxState, serverId: string): void {
  const rows = activityRowsToSave(state.items);
  saveLastCounts(getCurrentPrincipalId(), serverId, {
    activity: {
      items: rows,
      groups: state.groups,
      totalCount: state.totalCount,
      totalUnreadCount: state.totalUnreadCount,
      activeUnreadCount: state.activeUnreadCount,
      hasMore: state.hasMore || state.items.length > rows.length,
    },
  });
}

/**
 * A reset answer was accepted: on `serverId` a clean first page of the plain
 * All list (saved now, and followed), or null (stale, another list, a server
 * reset or another person: nothing followed).
 */
export function noteSavedActivityPage(state: InboxState | null, serverId: string | null): void {
  pageServerId = serverId;
  if (state && serverId !== null) savePage(state, serverId);
}

/**
 * Save a change to the followed window (a read, Mark as Unread, a live
 * message). A new window (a reset answer, a filter change, the server reset)
 * is not one: noteSavedActivityPage decides about it.
 */
export function followSavedActivityPage(store: StoreApi<InboxState>, currentServerId: () => string | null): void {
  store.subscribe((state, previous) => {
    if (
      pageServerId === null
      || state.items === previous.items
      || !state.hasAcceptedWindow
      || state.savedWindow
      || state.acceptedWindowGeneration !== previous.acceptedWindowGeneration
      || state.filter !== "all"
      || state.channelFilterId !== null
      || state.scope !== null
      || state.searchQuery !== ""
      || state.sortDirection !== "desc"
      || currentServerId() !== pageServerId
    ) return;
    savePage(state, pageServerId);
  });
}
