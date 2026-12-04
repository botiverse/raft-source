/**
 * #triage:#682: this person's own read-all, from its send until its answer
 * reaches the read ledger (applyReadAllAck). In that gap the ledger still
 * holds the cursor from before the read, so a re-count of the conversation (a
 * message load, a live message, a gap sync) would count the messages just
 * read and raise the row the person just opened. While held, a projection may
 * not raise a read row of that conversation (projectInboxItem) unless
 * something moved past the read: a newer read-state version (the answer
 * itself, Mark as Unread or a read on another device), a mark, or a counted
 * message past the row's activity. It ends with that newer version, a failed
 * write, another server or person, or its deadline.
 */
import { currentTimeMs } from "@botiverse/raft-shared";
import { compareActivitySeq } from "./activitySeq";
import { isScopeMarkedUnread } from "./markedUnreadStore";
import { getAcceptedReadState } from "./readStateSync";
import type { ReadStateProjection } from "./readStateSync";
import { isReadWriteIdentityCurrent } from "./receiverPrivateIngress";

type ReadWriteIdentity = { serverId: string | null; serverEpoch: number; principalId: string | null };
export type InFlightReadHold = { identity: ReadWriteIdentity; readStateVersion: number; until: number };

/** As long as Activity's other local read holds (INBOX_LOCAL_MUTATION_HOLD_MS). */
export const IN_FLIGHT_READ_HOLD_MS = 90_000;

const holds = new Map<string, InFlightReadHold>();

/** A read-all of `scopeId` was sent as `identity`: hold its read rows read. */
export function holdInFlightRead(identity: ReadWriteIdentity, scopeId: string, nowMs = currentTimeMs()): InFlightReadHold {
  const hold = {
    identity,
    readStateVersion: getAcceptedReadState(identity.serverId, scopeId)?.readStateVersion ?? 0,
    until: nowMs + IN_FLIGHT_READ_HOLD_MS,
  };
  holds.set(scopeId, hold);
  return hold;
}

/** Its write failed: the read did not happen. A later read's hold stays. */
export function releaseInFlightRead(scopeId: string, hold: InFlightReadHold): void {
  if (holds.get(scopeId) === hold) holds.delete(scopeId);
}

/** Does an in-flight read keep this read row read against `projection` (which would raise it)? */
export function inFlightReadKeepsRead(
  scopeId: string | null,
  row: { unreadCount: number; latestActivitySeq?: string | null; readStateLatestActivitySeq?: string | null },
  projection: ReadStateProjection,
  nowMs = currentTimeMs(),
): boolean {
  if (!scopeId || row.unreadCount > 0 || projection.unreadCount <= 0) return false;
  const hold = holds.get(scopeId);
  if (!hold) return false;
  const ledgerVersion = getAcceptedReadState(hold.identity.serverId, scopeId)?.readStateVersion ?? 0;
  if (nowMs > hold.until || !isReadWriteIdentityCurrent(hold.identity) || ledgerVersion > hold.readStateVersion) {
    holds.delete(scopeId);
    return false;
  }
  if (isScopeMarkedUnread(scopeId)) return false;
  // A counted message past the row's activity is newer than the read: it counts.
  const activity = row.readStateLatestActivitySeq ?? row.latestActivitySeq ?? null;
  const through = projection.throughSeq;
  return through != null && activity != null && compareActivitySeq(String(through), activity) <= 0;
}

/** TEST-ONLY. */
export function resetInFlightReadHoldsForTests(): void {
  holds.clear();
}
