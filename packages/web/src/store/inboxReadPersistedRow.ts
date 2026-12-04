/**
 * #triage:#618: a read persisted here (`read_persisted`) for a conversation
 * whose row the loaded Activity list does not show re-read the whole list
 * (1,514 of the desktop fallbacks, AndyLok, #triage:7b10083e). A listed row
 * is already patched in place (inboxRowPosition.ts readPersistedByPosition,
 * flag `inbox_row_position_v1`; step 3a otherwise). A row not listed can only
 * matter to the list if it is past the loaded window, its unread in the
 * totals: with the flag on and the settled plain All list, nothing is read
 * when no more rows follow, when its channel facet is not listed (it has no
 * row at all), or when every row of that facet is loaded. Otherwise the list
 * is re-read as before, now saying why (`X-Raft-Fetch-Refused`):
 * `flag_off`, `not_settled`, `patch_incomplete` (a listed row the read could
 * not be applied to here: a joint one, or step 3a's eligible_sent), or
 * `not_listed` with the detail `row_loaded` (its facet has rows past the
 * window) or `row_parent_unknown` (a thread whose channel is not known here).
 *
 * #triage:#645: a list not settled only for now, while an Activity read is
 * in flight (loading, no accepted window yet, the saved page from the last
 * session, or a read in flight on a settled window), used to re-read with
 * `not_settled`, a read folded in after the one in flight. Now the read
 * waits (decideReadPersisted) and is decided again when that read has
 * finished (settleReadPersistedWaits, from
 * inboxStore loadInbox): on the settled list as above; still not settled
 * with nothing in flight (the answer was discarded or failed), re-read as
 * before (`not_settled`); a trailing reset started as that read finished
 * reads after the read was persisted, so its answer stands for it. Waits still open
 * READ_PERSISTED_WAIT_MS after the first of them began re-read as before. A settled list that is not
 * the plain All list (a filter, facet, scope, search or sort) re-reads at
 * once with `not_settled`, as before.
 */
import { currentTimeMs } from "@botiverse/raft-shared";
import type { InboxInsertRefusal, InboxRefreshRefusal } from "@botiverse/raft-shared";
import { emitStateTransitionTrace } from "../utils/stateTransitionTrace";
import { useChannelStore } from "./channelStore";
import { inboxItemChannelId } from "./inboxItem";
import { groupHasUnloadedRows } from "./inboxRowInsert";
import { readPersistedSkipsListReread, rowPositionOn } from "./inboxRowPosition";
import type { InboxState } from "./inboxStore";
import { registerServerReset } from "./serverResetRegistry";
import { useServerStore } from "./serverStore";
import { useThreadStore } from "./threadStore";

/** Why the list is re-read for a persisted read, or null: nothing is read. */
export type ReadPersistedReread = { refused: InboxRefreshRefusal; detail?: InboxInsertRefusal; wait?: true } | null;

/**
 * `settled` / `plainSettled`: inboxListSettled(state) / inboxListSettled(state, true).
 * Applies the read to a listed row in place first (readPersistedSkipsListReread).
 */
export function readPersistedReread(state: InboxState, scopeId: string, serverId: string | null, settled: boolean, plainSettled: boolean): ReadPersistedReread {
  if (readPersistedSkipsListReread(state.items, scopeId, serverId, settled)) return null;
  const on = rowPositionOn(serverId);
  if (state.items.some((item) => inboxItemChannelId(item) === scopeId)) return { refused: on ? "patch_incomplete" : "flag_off" };
  if (!on) return { refused: "flag_off" };
  if (!plainSettled) return settled ? { refused: "not_settled" } : { refused: "not_settled", wait: true }; // #645: not settled yet: wait for it
  if (state.hasMore) {
    const groupId = readScopeGroupId(scopeId);
    if (groupId === null) return { refused: "not_listed", detail: "row_parent_unknown" };
    if (groupHasUnloadedRows(state, groupId)) return { refused: "not_listed", detail: "row_loaded" };
  }
  emitStateTransitionTrace({
    domain: "inbox", event: "activity:read_persisted_unlisted", entityId: scopeId, outcome: "noop",
    outcomeDetail: `trigger=read_persisted;has_more=${state.hasMore ? 1 : 0}`, touched: 0, timestamp: currentTimeMs(),
  }, { "inbox.inplace.trigger": "read_persisted", "inbox.inplace.reread": "unlisted" });
  return null;
}

/** The channel facet a read scope's row would sit in: the channel or DM itself, a thread's parent; null when not known here. */
function readScopeGroupId(scopeId: string): string | null {
  const channels = useChannelStore.getState();
  if (channels.channels.some((channel) => channel.id === scopeId) || channels.dmChannels.some((channel) => channel.id === scopeId)) return scopeId;
  const threads = useThreadStore.getState();
  const followed = threads.followedThreads.find((thread) => thread.threadChannelId === scopeId);
  if (followed) return followed.parentChannelId;
  return null;
}

/** #645: how long the first of the reads waiting for a settled list waits (all of them, one timer) before they re-read as before. */
export const READ_PERSISTED_WAIT_MS = 10_000;

/** What the waits need from the inbox store (registered by it: no runtime import of the store here). */
export type ReadPersistedPort = {
  state: () => InboxState;
  settled: (state: InboxState, plain?: boolean) => boolean;
  /** An Activity read is in flight. */
  busy: () => boolean;
  reread: (trigger: "read_persisted", refused?: InboxRefreshRefusal, detail?: InboxInsertRefusal) => void;
};

let port: ReadPersistedPort | null = null;
const waits = new Set<string>(); // scopeIds read on the current server (the listener admits no other; a server switch clears them)
let waitTimer: ReturnType<typeof setTimeout> | null = null;

export function registerReadPersistedPort(next: ReadPersistedPort): void {
  port = next;
}

function clearWaits(): void {
  waits.clear();
  if (waitTimer !== null) clearTimeout(waitTimer);
  waitTimer = null;
}

registerServerReset(clearWaits);

/** A read persisted for `scopeId` on `serverId` while Activity is loaded or loading: re-read the list, wait, or nothing. */
export function decideReadPersisted(scopeId: string, serverId: string | null): void {
  if (!port) return;
  const state = port.state();
  const reread = readPersistedReread(state, scopeId, serverId, port.settled(state), port.settled(state, true));
  if (!reread) return;
  // Not settled with nothing in flight (a failed first load, the saved page): no answer to wait for.
  if (!reread.wait || !port.busy()) return port.reread("read_persisted", reread.refused, reread.detail);
  waits.add(scopeId);
  waitTimer ??= setTimeout(() => {
    waitTimer = null;
    const waited = waits.size > 0;
    waits.clear();
    if (waited) port?.reread("read_persisted", "not_settled");
  }, READ_PERSISTED_WAIT_MS);
}

/** The Activity read in flight has finished: decide the reads waiting for it (inboxStore loadInbox). */
export function settleReadPersistedWaits(): void {
  if (!port || waits.size === 0) return;
  const pending = [...waits];
  clearWaits();
  // A reset that started just now (the trailing one) reads after every waiting read was persisted.
  if (port.busy()) return;
  const serverId = useServerStore.getState().current?.id ?? null;
  const state = port.state();
  for (const scopeId of pending) {
    const reread = readPersistedReread(state, scopeId, serverId, port.settled(state), port.settled(state, true));
    if (reread) port.reread("read_persisted", reread.refused, reread.detail);
  }
}

/** Test seam. */
export function resetReadPersistedWaitsForTests(): void {
  clearWaits();
}
