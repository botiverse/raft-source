import { useChannelStore } from "./channelStore";
import { authorityRevisionIsNewer, useChannelAuthorityStore } from "./channelAuthorityStore";
import { findStoredChannel } from "./storedChannel";
import { registerServerReset } from "./serverResetRegistry";

/**
 * The two ways the web asks the server for the viewer's authority on one
 * channel. Both are a single-channel read (GET /channels/:id through
 * ensureChannel), which writes the authority store from its answer.
 */

const firstReads = new Map<string, Promise<unknown>>();
/** Per channel, the highest `channel:authority-updated` revision a re-read is in flight for. */
const changeReads = new Map<string, number>();

/**
 * A channel shown whose authority is not known yet: read it once. One request
 * in flight per channel; a failed read is not retried until the channel is
 * shown again.
 */
export function requestChannelAuthority(channelId: string): void {
  if (firstReads.has(channelId)) return;
  if (useChannelAuthorityStore.getState().byChannel[channelId]) return;
  const read: Promise<unknown> = useChannelStore.getState().ensureChannel(channelId, { refresh: true, reason: "ensure" })
    .catch(() => null)
    .finally(() => {
      // Only this read's own entry: after a server reset a newer read may hold the slot.
      if (firstReads.get(channelId) === read) firstReads.delete(channelId);
    });
  firstReads.set(channelId, read);
}

/**
 * `channel:authority-updated` ({ channelId, channelRole, authorityRevision }):
 * the viewer's role there changed. The event has no capabilities, so when it
 * says more than what is stored (authorityRevisionIsNewer) the channel is
 * read again, once per revision: a redelivered event, or one at or below a
 * revision a read is already in flight for, asks nothing. The event goes to
 * the person's room, which spans their servers: a channel this server's store
 * does not hold is left alone (it is read when it is shown).
 */
export function refetchChannelAuthorityAfterChange(channelId: string, revision: number): void {
  const held = findStoredChannel(useChannelStore.getState(), channelId) !== undefined
    || useChannelAuthorityStore.getState().byChannel[channelId] !== undefined;
  if (!held || !authorityRevisionIsNewer(channelId, revision)) return;
  if ((changeReads.get(channelId) ?? Number.NEGATIVE_INFINITY) >= revision) return;
  changeReads.set(channelId, revision);
  void useChannelStore.getState().ensureChannel(channelId, { refresh: true, reason: "refresh" })
    .catch(() => null)
    .finally(() => {
      if (changeReads.get(channelId) === revision) changeReads.delete(channelId);
    });
}

/**
 * Forget the reads in flight. Runs on every server reset: a read started
 * before the reset is dropped by the store's epoch check, so leaving it listed
 * would make the remounted panel skip its own read and keep gated entries
 * hidden. Tests call it directly.
 */
export function resetChannelAuthorityReads(): void {
  firstReads.clear();
  changeReads.clear();
}

registerServerReset(resetChannelAuthorityReads);
