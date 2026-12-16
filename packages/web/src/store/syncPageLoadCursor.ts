/**
 * The incremental-sync cursor from page load (#proj-deploy:#102).
 *
 * Without one, a deploy's reconnect took a cursor and read every list again
 * (10 snapshots per tab, in the same two minutes for every tab: after the
 * v1.68.0 drain the inbox, followed-thread, sync/changes and sidebar-order
 * reads were a third of primary connection time). So the first connect of a
 * page gets its cursor within PAGE_LOAD_SYNC_JITTER_MS (random: page loads of
 * a forced refresh arrive together): the one an earlier page of this tab
 * saved, brought up to date by one pull, or else a new one. The next
 * reconnect is then one incremental pull.
 *
 * Contract (@botiverse/raft-shared syncChanges.ts: cursor before snapshots):
 * a saved cursor was taken before this page read any list, so pulling from it
 * only brings again what the lists hold (harmless upserts). A new one is taken
 * after the boot lists were read (they are fetched by the inline boot script
 * before any app code runs, so the cursor cannot go first without delaying
 * first paint by a round trip). Pushed changes in between (read state, Done,
 * follow level) have their own live events. The sidebar order has none
 * (PATCH /servers/:id/sidebar-order emits nothing), so once the new cursor is
 * taken the sidebar order is read once more (afterNewCursor): one small GET per
 * page load, inside the page-load jitter, never on a reconnect's pull.
 *
 * Adoption window: SYNC_CURSOR_MAX_AGE_MS counts from the cursor's last save,
 * i.e. the last successful start or pull, not from page load. A tab idle with
 * no reconnect for longer reads every list on its next reload as before; the
 * saved cursor mostly helps reloads soon after a reconnect or a deploy. That
 * is accepted: it caps how far behind an adopted cursor can be (a page or two,
 * not SYNC_MAX_PAGES and a full fallback).
 */
import type { SyncChangesCursor } from "@botiverse/raft-shared";

import type { SyncChangesSession, SyncCursorStore } from "./syncChangesClient";

const PAGE_LOAD_SYNC_JITTER_MS = 10_000;
let pageLoadSyncTimer: ReturnType<typeof setTimeout> | null = null;
/** Bumped by every schedule and cancel: a start that settles after either is stale. */
let pageLoadGeneration = 0;

/** sessionStorage: survives a reload of this tab, not shared with other tabs, gone with the tab. */
export const SYNC_CURSOR_STORAGE_KEY = "slock_sync_cursor";
/**
 * A saved cursor whose last save (start or pull) is older than this is not
 * adopted: take a new one. Kept short so a reload wave (every tab of a forced
 * refresh) pulls a page or two each, not up to SYNC_MAX_PAGES that then fall
 * back to reading every list.
 */
export const SYNC_CURSOR_MAX_AGE_MS = 15 * 60_000;

type StoredSyncCursor = { userId: string; serverId: string; cursor: string; savedAt: number };

/** One saved cursor per tab, for one person and server; any other reads as none. */
export function sessionSyncCursorStore(serverId: string, userId: () => string | null): SyncCursorStore {
  return {
    load() {
      const raw = sessionStorage.getItem(SYNC_CURSOR_STORAGE_KEY);
      if (!raw) return null;
      const stored = JSON.parse(raw) as Partial<StoredSyncCursor> | null;
      const owner = userId();
      if (!stored || !owner || stored.userId !== owner || stored.serverId !== serverId) return null;
      if (typeof stored.cursor !== "string" || !stored.cursor || typeof stored.savedAt !== "number") return null;
      if (Date.now() - stored.savedAt > SYNC_CURSOR_MAX_AGE_MS) return null;
      // The producing adapter: this string is a cursor the server returned and this tab saved.
      return stored.cursor as SyncChangesCursor;
    },
    save(cursor) {
      const owner = userId();
      if (!cursor || !owner) {
        sessionStorage.removeItem(SYNC_CURSOR_STORAGE_KEY);
        return;
      }
      const stored: StoredSyncCursor = { userId: owner, serverId, cursor, savedAt: Date.now() };
      sessionStorage.setItem(SYNC_CURSOR_STORAGE_KEY, JSON.stringify(stored));
    },
  };
}

export function cancelPageLoadSync(): void {
  if (pageLoadSyncTimer) clearTimeout(pageLoadSyncTimer);
  pageLoadSyncTimer = null;
  pageLoadGeneration += 1;
}

/**
 * First connect of a page: adopt the saved cursor at once (a reconnect before
 * the delay pulls from it), then, after the delay and only if this session is
 * still the bridge's and the socket is up, pull it up to date or take a new
 * one. A reconnect in between cancels this (cancelPageLoadSync): its own
 * path pulls or takes the cursor and reads every list after it.
 * `afterNewCursor`: runs once when a new cursor was taken here (not adopted),
 * for the lists no push keeps current (the sidebar order).
 */
export function schedulePageLoadSync(
  session: SyncChangesSession,
  isCurrent: () => boolean,
  isConnected: () => boolean,
  afterNewCursor: () => void,
): void {
  cancelPageLoadSync();
  const generation = pageLoadGeneration;
  const adopted = session.adoptStoredCursor();
  pageLoadSyncTimer = setTimeout(() => {
    pageLoadSyncTimer = null;
    if (!isCurrent() || session.isDisposed || !isConnected()) return;
    if (adopted && session.hasCursor) void session.pull();
    else if (!session.hasCursor) {
      void session.start().then((ok) => {
        if (ok && generation === pageLoadGeneration && isCurrent() && !session.isDisposed) afterNewCursor();
      });
    }
  }, Math.floor(Math.random() * PAGE_LOAD_SYNC_JITTER_MS));
}
