/**
 * #raft-architecture:#67: the live count of an Activity row the per-row
 * position rule does not take (a joint conversation's row; activityRowPosition.ts
 * applies to none of them). A joint row's seqs are the global messages.seq,
 * like any row's; what differs is its served display pair
 * (latestActivitySeq and its message), which can point at a different
 * message than the storage-latest one (quiet lines, pre-mute, a zero-reply
 * parent). Pinned by the `joint_live` contract cases
 * (contract-cases/activity-row/, README "The joint live rule").
 *
 * The client patches such a row in place: a live message that counts adds one
 * to its unread and becomes its latest message. The list read the message
 * asks for usually comes back before the read model has the message, and its
 * served display seq cannot say so (it can name another message than the
 * latest, at or past the live one). So the row keeps what the live message showed
 * until an answer carries that message itself, by id; then the answer's count
 * is taken. A client keeps a fallback bound (JOINT_LIVE_KEEP_MS from the
 * latest live message) so a row whose answers never catch up is not kept
 * forever: past it the answer is taken as it is.
 *
 * Two more steps of the same family (#67, AndyLok ac9589e7, Tenny 9959d843):
 * - Where a new live message goes (placeJointLive). A joint row has no seq
 *   comparable between its live messages and its served row, so none is
 *   compared: the same message id as the row's latest message is a duplicate
 *   (dropped); a different id whose server-stored createdAt is strictly after
 *   the row's latest message's is applied (the unread predicate still decides
 *   whether it counts) and kept by id as above; anything else (the same time
 *   or older, or either time missing) is not patched: the client re-reads and
 *   the answer decides. Never dropped by seq.
 * - A read here (the open conversation) shows the row read and holds it read
 *   against answers at the message it was read at (by id) that do not have
 *   the read yet, or at an older message (by time), until an answer shows it
 *   read there, an answer has a newer message (by time), or the same bound
 *   passes.
 *
 * The keep holds the live count only when a live raise counted (Tenny #67
 * 31826b2c, point 2): a live message that did not count (the predicate's
 * false or null) keeps its message over an answer without it and takes the
 * answer's count, as web (preserveNewerChannelActivity `counts`) and the app
 * do.
 */

/** The fallback bound on the keep (web: the stale-list bound, INBOX_LOCAL_MUTATION_HOLD_MS; the app's live high-water). */
export const JOINT_LIVE_KEEP_MS = 90_000;

export type ActivityJointRowState = {
  unreadCount: number;
  hasMention: boolean;
  mentionOnly: boolean;
  /** The row's latestActivitySeq as shown (the served one, or the live message's). Display only: never compared with a live message's. */
  position: string | null;
  /** The row's latest message (a thread's latestActivityMessageId, a channel or DM's lastMessageId). */
  messageId: string;
  /** That message's server-stored createdAt (ISO 8601: a channel or DM's lastMessageAt, a thread's lastActivityAt); null: unknown. */
  messageAt: string | null;
  /** A thread row: its reply count as shown. Absent: a channel or DM row. */
  replyCount?: number;
  /**
   * The latest live message the row shows over its answers, when it came (the
   * fallback bound runs from there), a thread's reply count with it, and
   * whether a live raise counted since the keep began (the kept count is the
   * live one only then).
   */
  live?: { messageId: string; atMs: number; replyCount?: number; counts: boolean };
  /** The message the row was read at here, its createdAt, and when the read was (the read hold). */
  readHold?: { messageId: string; messageAt: string | null; atMs: number };
};

/** A served joint row, as an answer carries it. */
export type ActivityJointRowAnswer = Pick<ActivityJointRowState, "unreadCount" | "hasMention" | "mentionOnly" | "position" | "messageId" | "messageAt" | "replyCount">;

export type ActivityJointRowEvent =
  /** `counts` / `mentionsViewer`: the unread predicate's verdict (`counts: null`, cannot be judged: not counted, the list read decides). `createdAt`: the message's server-stored createdAt (null: missing). */
  | { type: "live"; seq: string; messageId: string; createdAt: string | null; counts: boolean | null; mentionsViewer: boolean }
  | { type: "answer"; row: ActivityJointRowAnswer }
  /** Read here (the conversation open): the row shows read at the message it shows. */
  | { type: "read" };

export type JointLivePlacement = "duplicate" | "apply" | "reread";

const timeMs = (iso: string | null | undefined): number | null => {
  const ms = iso == null ? Number.NaN : Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

/**
 * Where a live message for a joint row goes (Tenny 9959d843): by id, then by
 * the two server-stored createdAt times, never by seq. `shown`: the row's
 * latest message and its time; `message`: the live one.
 */
export function placeJointLive(shown: { messageId: string | null; messageAt: string | null | undefined }, message: { id: string; createdAt: string | null | undefined }): JointLivePlacement {
  if (shown.messageId !== null && message.id === shown.messageId) return "duplicate";
  const created = timeMs(message.createdAt);
  const shownAt = timeMs(shown.messageAt);
  return created !== null && shownAt !== null && created > shownAt ? "apply" : "reread";
}

/** Is `served` (an answer's latest message time) strictly after `held` (a read's)? Unknown either side: no. */
export function jointMessageNewer(served: string | null | undefined, held: string | null | undefined): boolean {
  const a = timeMs(served);
  const b = timeMs(held);
  return a !== null && b !== null && a > b;
}

/**
 * Does an answer whose row's latest message is `servedMessageId` (a thread:
 * with `servedReplyCount` replies) leave the row as the live message `live`
 * showed it? Yes until the answer carries that message (a thread: or more
 * replies than the row showed with it), within the bound.
 */
export function jointAnswerKeepsLive(live: { messageId: string; atMs: number; replyCount?: number } | undefined, servedMessageId: string | null | undefined, nowMs: number, servedReplyCount?: number): boolean {
  if (!live) return false;
  if (servedMessageId === live.messageId) return false;
  if (live.replyCount !== undefined && servedReplyCount !== undefined && servedReplyCount > live.replyCount) return false;
  return nowMs - live.atMs <= JOINT_LIVE_KEEP_MS;
}

export function reduceActivityJointRow(row: ActivityJointRowState, event: ActivityJointRowEvent, nowMs: number): ActivityJointRowState {
  if (event.type === "live") {
    if (placeJointLive(row, { id: event.messageId, createdAt: event.createdAt }) !== "apply") return row;
    const counts = event.counts === true;
    // A raise that counted stays the kept count until the keep ends.
    const held = row.live !== undefined && nowMs - row.live.atMs <= JOINT_LIVE_KEEP_MS ? row.live : undefined;
    const keptCounts = counts || held?.counts === true;
    const replyCount = row.replyCount === undefined ? undefined : row.replyCount + 1;
    return {
      ...row,
      unreadCount: row.unreadCount + (counts ? 1 : 0),
      hasMention: row.hasMention || event.mentionsViewer,
      mentionOnly: counts ? false : row.mentionOnly || (row.unreadCount === 0 && event.mentionsViewer),
      position: event.seq,
      messageId: event.messageId,
      messageAt: event.createdAt,
      ...(replyCount === undefined ? {} : { replyCount }),
      live: { messageId: event.messageId, atMs: nowMs, ...(replyCount === undefined ? {} : { replyCount }), counts: keptCounts },
    };
  }
  if (event.type === "read") {
    return { ...row, unreadCount: 0, hasMention: false, mentionOnly: false, readHold: { messageId: row.messageId, messageAt: row.messageAt, atMs: nowMs } };
  }
  const hold = row.readHold;
  const holding = hold !== undefined && nowMs - hold.atMs <= JOINT_LIVE_KEEP_MS;
  if (jointAnswerKeepsLive(row.live, event.row.messageId, nowMs, event.row.replyCount)) {
    // Without the live message: the row keeps it, and its count only where a live raise counted.
    if (row.live?.counts || holding) return row;
    return { ...row, unreadCount: event.row.unreadCount, hasMention: event.row.hasMention, mentionOnly: event.row.mentionOnly };
  }
  if (!hold || !holding) return { ...event.row };
  if (event.row.messageId === hold.messageId) {
    // At the message read: the hold ends when the answer has the read.
    if (event.row.unreadCount === 0 && !event.row.hasMention) return { ...event.row };
  } else if (jointMessageNewer(event.row.messageAt, hold.messageAt)) {
    // A newer message than the one read (by time): served as it is.
    return { ...event.row };
  }
  // The answer without the read yet, or at an older message: shown read.
  return { ...event.row, unreadCount: 0, hasMention: false, mentionOnly: false, readHold: hold };
}
