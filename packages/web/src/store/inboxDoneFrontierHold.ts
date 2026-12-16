// #triage:#694: a Done on a row with no read-state marker (a thread with no
// replies: its read marker stays null on both list paths) has no marker to
// hold on (inboxStore's Done hold), so a list read right after the write,
// served while RisingWave's done filter (`thread_follows.done_at`) lags,
// listed the row again. Such a Done holds on the row's `doneFrontierSeq`
// instead (the parent message's seq for a thread with no replies): a served
// row is kept out only while that value is EXACTLY the one Done covered and
// its latest message is the same one. Equality, never order: a thread's first
// reply has a seq in the thread's own domain, which can be lower than (or by
// chance equal to) the parent's; its message id still differs. Any other
// value, a live message that would bring the row back, or the cap (from the
// write) shows it. The cap is the shared done_frontier_hold rule's capMs, the
// marker hold's bound (inboxStore INBOX_LOCAL_MUTATION_HOLD_MS); it was 10 s
// (relists measured up to ~9 s) until #triage:#767, where RisingWave lagged
// 21-30 s behind the writes of a burst of Dones.
//
// The cap runs from the write only (the shared done_frontier_hold rule): while
// the write is in flight the hold stands, up to INBOX_DONE_FRONTIER_WRITE_HOLD_MS
// from the write's send, so a write that never settles does not hide the row
// for good. Since #triage:#823 a Done write can wait in its server's queue
// (inboxActivityWrites) before it is sent: until then the hold has no
// deadline (startInboxDoneFrontierHoldCap starts it), so a long queue does not
// show rows whose writes have not been sent yet.
// Before #triage:#767 the cap ran from markDone too: in a burst of Dones (189
// in 2.5 min) writes took longer than it, and a list answer then (often the
// next Done's own refresh) showed the row and dropped its hold before its
// write landed, so the Done was traced held=false.
//
// Kept apart from the marker holds, which everything else that asks "is this
// row held" reads (hasInboxLocalRowHold, the live reopen check, the
// unconfirmed-Done count): this hold yields to new activity instead of
// standing against it. Keys are getInboxItemKey's.
import { AWAITING_SEND } from "./inboxActivityWrites";
import { getInboxItemKey } from "./inboxItem";
import type { InboxItem } from "./inboxStore";

type ConversationRow = Extract<InboxItem, { kind: "channel" | "dm" | "thread" }>;

/** capMs (= inboxStore INBOX_LOCAL_MUTATION_HOLD_MS; not imported: inboxStore imports this module). */
export const INBOX_DONE_FRONTIER_HOLD_MS = 90_000;
/** The bound while the write is in flight: the same INBOX_LOCAL_MUTATION_HOLD_MS, from the write's send. */
export const INBOX_DONE_FRONTIER_WRITE_HOLD_MS = 90_000;

const holds = new Map<string, { frontier: string; messageId: string; until: number }>();

/** The row's latest message: a thread with no replies shows its parent message. */
const latestMessageId = (item: ConversationRow): string => (item.kind === "thread" ? item.latestActivityMessageId : item.lastMessageId);

function hold(key: string, frontier: string, messageId: string, nowMs: number, capMs: number): number {
  const until = nowMs + capMs;
  holds.set(key, { frontier, messageId, until });
  return until;
}

/**
 * Hold `item` on its frontier until its write is sent and while it is in
 * flight: the hold's deadline (none yet: AWAITING_SEND, until
 * startInboxDoneFrontierHoldCap), or null for a row with no frontier (an
 * older server's).
 */
export function holdInboxDoneFrontier(item: ConversationRow): number | null {
  const key = getInboxItemKey(item);
  holds.delete(key);
  return typeof item.doneFrontierSeq === "string" ? hold(key, item.doneFrontierSeq, latestMessageId(item), 0, AWAITING_SEND) : null;
}

/** The write for this row is sent now: its hold, if still armed, runs INBOX_DONE_FRONTIER_WRITE_HOLD_MS from here (the new deadline; null: none). */
export function startInboxDoneFrontierHoldCap(key: string, nowMs: number): number | null {
  const held = holds.get(key);
  return held ? hold(key, held.frontier, held.messageId, nowMs, INBOX_DONE_FRONTIER_WRITE_HOLD_MS) : null;
}

/**
 * The write for this row succeeded: its hold, if still armed, runs its cap
 * from now (the new deadline; null: none). Still armed means no answer has
 * shown the row (one would have dropped it), so a write slower than the cap
 * is held too (up to INBOX_DONE_FRONTIER_WRITE_HOLD_MS).
 */
export function restartInboxDoneFrontierHold(key: string, nowMs: number): number | null {
  const held = holds.get(key);
  return held ? hold(key, held.frontier, held.messageId, nowMs, INBOX_DONE_FRONTIER_HOLD_MS) : null;
}

/** A live message that would bring this conversation's row back ends its hold. */
export function releaseInboxDoneFrontierHolds(channelId: string): void {
  if (holds.size === 0) return;
  for (const key of [`thread:${channelId}`, `channel:${channelId}`, `dm:${channelId}`]) holds.delete(key);
}

export function forgetInboxDoneFrontierHold(key: string): void {
  holds.delete(key);
}

export function clearInboxDoneFrontierHolds(): void {
  holds.clear();
}

/**
 * A served row under a frontier hold: true, keep it out (the same frontier
 * and latest message, inside the cap); false, it shows and the hold ends;
 * undefined, no hold.
 */
export function inboxDoneFrontierHoldKeepsOut(key: string, item: ConversationRow, nowMs: number): boolean | undefined {
  const held = holds.get(key);
  if (!held) return undefined;
  if (nowMs <= held.until && item.doneFrontierSeq === held.frontier && latestMessageId(item) === held.messageId) return true;
  holds.delete(key);
  return false;
}
