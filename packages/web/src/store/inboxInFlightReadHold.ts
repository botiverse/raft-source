/**
 * #triage:#682: this person's own read-all, from its send until its own
 * answer (the read's ack) reaches the read ledger (applyReadAllAck). In that
 * gap the ledger still holds the cursor from before the read, so a re-count of
 * the conversation (a message load, a live message, a gap sync) would count
 * the messages just read and raise the row the person just opened, and a list
 * answer the server computed before the read committed still counts them.
 *
 * While held, a projection may not raise a read row of that conversation
 * (projectInboxItem) unless something moved past the read: a mark, or a
 * counted message past the row's activity (the newest message the re-count
 * counted, not the newest loaded one: a quiet line past the read is loaded,
 * not counted, and does not move the row; #raft-architecture:#67, Tenny
 * 8d7b996f). The row's activity stands in for the read's seq (a read-all
 * covers it); the shared rule judges the same `recount` against the row's
 * readSeq. A re-count whose newest counted message has no seq cannot be
 * judged: the row stays read and is re-read (the shared rule's `unjudged`).
 * A quiet line that only lights the @ waits for the read's answer.
 *
 * Nor does a served answer end it (inFlightReadHoldsAnswer): the read moves
 * the cursor past what the row shows (a quiet line it does not show), so an
 * answer past the shown position can still be one the read covered; only an
 * answer past the ack's cursor is new (the ack's own hold,
 * activityReadHoldCovers; #raft-architecture:#67, Tenny f9020bd2).
 *
 * It ends with this read's own ack (releaseInFlightRead from the write's
 * answer), a failed write, another server or person, its deadline, or a
 * Mark as Unread (here, or a newer read state that does not move the cursor
 * past the one held when the read was sent, or carries the mark). Another
 * device's read that moves the cursor forward is not this read's ack (Tenny
 * 19269854): it does not end the hold, whatever position it reaches.
 */
import type { InboxRefreshTrigger } from "@botiverse/raft-shared";
import { currentTimeMs } from "@botiverse/raft-shared";
import { compareActivitySeq } from "./activitySeq";
import { isScopeMarkedUnread } from "./markedUnreadStore";
import { getAcceptedReadState } from "./readStateSync";
import type { ReadStateProjection } from "./readStateSync";
import { isReadWriteIdentityCurrent } from "./receiverPrivateIngress";

type ReadWriteIdentity = { serverId: string | null; serverEpoch: number; principalId: string | null };
/**
 * `readStateVersion`, `maxReadSeq`: the ledger's read state when the read was
 * sent (null: none). `keptAnswerSeq`: the newest activity of a served answer
 * it kept read (`unknown`: one without a seq; null: none), which its ack judges.
 */
export type InFlightReadHold = {
  identity: ReadWriteIdentity; readStateVersion: number; maxReadSeq: number | null; until: number; keptAnswerSeq: string | null;
};

/** As long as Activity's other local read holds (INBOX_LOCAL_MUTATION_HOLD_MS). */
export const IN_FLIGHT_READ_HOLD_MS = 90_000;

const holds = new Map<string, InFlightReadHold>();

/** A read-all of `scopeId` was sent as `identity`: hold its read rows read. */
export function holdInFlightRead(identity: ReadWriteIdentity, scopeId: string, nowMs = currentTimeMs()): InFlightReadHold {
  const accepted = getAcceptedReadState(identity.serverId, scopeId);
  const hold = {
    identity,
    readStateVersion: accepted?.readStateVersion ?? 0,
    maxReadSeq: accepted?.maxReadSeq ?? null,
    until: nowMs + IN_FLIGHT_READ_HOLD_MS,
    keptAnswerSeq: null,
  };
  holds.set(scopeId, hold);
  return hold;
}

/**
 * Its own ack reached the ledger (`ack`: the read's ack payload), or its write
 * failed (the read did not happen). A later read's hold stays. When it kept an
 * answer read with activity past the ack's cursor (or of unknown seq), that
 * answer had something the read did not cover, which nothing may bring back
 * now (a row not listed, a joint row, a missed live message): its row is
 * re-read. An answer the ack covers is read, and asks nothing.
 */
export function releaseInFlightRead(scopeId: string, hold: InFlightReadHold, ack?: { maxReadSeq?: unknown; seq?: unknown } | null): void {
  if (holds.get(scopeId) !== hold) return;
  holds.delete(scopeId);
  if (ack === undefined || hold.keptAnswerSeq === null) return;
  const through = ack?.maxReadSeq ?? ack?.seq;
  const covered = hold.keptAnswerSeq !== "unknown" && Number.isSafeInteger(through)
    && compareActivitySeq(hold.keptAnswerSeq, String(through)) <= 0;
  if (!covered) requestRowRead(scopeId, "row_unjudged", true);
}

/** The scope's hold while it still stands; an ended one is dropped. */
function standingHold(scopeId: string, nowMs: number): InFlightReadHold | null {
  const hold = holds.get(scopeId);
  if (!hold) return null;
  const accepted = getAcceptedReadState(hold.identity.serverId, scopeId);
  // A newer read state that does not move the cursor forward from where it was is a Mark as
  // Unread (from another device); one that moves it forward is another device's read, not this one's ack.
  const markedElsewhere = !!accepted && accepted.readStateVersion > hold.readStateVersion
    && (accepted.markedUnread || (hold.maxReadSeq !== null && accepted.maxReadSeq <= hold.maxReadSeq));
  if (nowMs > hold.until || !isReadWriteIdentityCurrent(hold.identity) || markedElsewhere) {
    holds.delete(scopeId);
    return null;
  }
  return isScopeMarkedUnread(scopeId) ? null : hold;
}

/**
 * Does an in-flight read keep its row read against a served answer that
 * would raise it? Before the read's ack, yes: the answer may have been
 * computed before the read committed, and the read's cursor is not known yet
 * (#raft-architecture:#67, Tenny f9020bd2). The caller lets a row a live
 * counted message raised since the read take its answer.
 */
export function inFlightReadHoldsAnswer(scopeId: string | null, answerSeq: string | null | undefined, nowMs = currentTimeMs()): boolean {
  const hold = scopeId ? standingHold(scopeId, nowMs) : null;
  if (!hold) return false;
  const kept = hold.keptAnswerSeq;
  if (answerSeq == null) hold.keptAnswerSeq = "unknown";
  else if (kept === null || (kept !== "unknown" && compareActivitySeq(answerSeq, kept) > 0)) hold.keptAnswerSeq = answerSeq;
  return true;
}

/** Re-read one row (inboxRowPosition, loaded on use); `insert`: one the list does not show is inserted from the answer. */
const rereadRow = (scopeId: string, trigger: InboxRefreshTrigger, insert: boolean): void => {
  void import("./inboxRowPosition").then(({ requestRowInsert, requestRowReread }) => (insert ? requestRowInsert : requestRowReread)(scopeId, trigger));
};
let requestRowRead = rereadRow;

/** Does an in-flight read keep this read row read against `projection` (which would raise it)? */
export function inFlightReadKeepsRead(
  scopeId: string | null,
  row: { unreadCount: number; latestActivitySeq?: string | null; readStateLatestActivitySeq?: string | null },
  projection: ReadStateProjection,
  nowMs = currentTimeMs(),
): boolean {
  if (!scopeId || row.unreadCount > 0 || projection.unreadCount <= 0) return false;
  if (!standingHold(scopeId, nowMs)) return false;
  // A counted message past the row's activity is newer than the read: it counts.
  // The newest COUNTED message, not throughSeq (the newest loaded one, which
  // may be a quiet line the row does not move for). Same seq numbering
  // (messages.seq) as the row's activity.
  const activity = row.readStateLatestActivitySeq ?? row.latestActivitySeq ?? null;
  const newest = projection.newestCountedMessage;
  if (!newest) return false;
  const counted = newest.seq;
  // Counted, but on no seq: not judged. Keep the row read and re-read it (the shared rule's `unjudged`).
  if (counted == null) {
    requestRowRead(scopeId, "row_unjudged", false);
    return true;
  }
  return activity != null && compareActivitySeq(String(counted), activity) <= 0;
}

/** TEST-ONLY: see the row re-reads this module asks for (null: the real one). */
export function setInFlightRowReadForTests(request: ((scopeId: string, trigger: InboxRefreshTrigger, insert: boolean) => void) | null): void {
  requestRowRead = request ?? rereadRow;
}

/** TEST-ONLY. */
export function resetInFlightReadHoldsForTests(): void {
  holds.clear();
}
