/**
 * An object row's Done or read, held against older list answers (task #33's
 * rule, on object rows). Moved out of inboxStore.ts (module-shape ratchet).
 */
import { currentTimeMs } from "@botiverse/raft-shared";
import { compareActivitySeq } from "./activitySeq";
import { AWAITING_SEND } from "./inboxActivityWrites";
import { getInboxItemKey, readInboxItem } from "./inboxItem";
import { isUnreadInboxFilter } from "./inboxLivePatch";
import type { InboxFilter, InboxItem, ObjectActivityItem } from "./inboxStore";

/** inboxStore INBOX_LOCAL_MUTATION_HOLD_MS (not imported: inboxStore imports this module). */
const OBJECT_ACTIVITY_HOLD_MS = 90_000;

/** A Done or read of an object row, still applied to served rows (see applyObjectActivityHolds). */
type ObjectActivityHold = { action: "done" | "read"; seq: string; until: number };
const objectActivityHolds = new Map<string, ObjectActivityHold>();

/** `until`: the hold's deadline (AWAITING_SEND: none until the Done's write is sent, startObjectDoneHoldCap). */
export function holdObjectActivity(item: ObjectActivityItem, action: ObjectActivityHold["action"], nowMs = currentTimeMs(), until = nowMs + OBJECT_ACTIVITY_HOLD_MS): void {
  objectActivityHolds.set(getInboxItemKey(item), { action, seq: item.doneFrontierSeq, until });
}

/** The object row's Done write is sent now (#triage:#823): its hold, if still waiting for it, runs its cap from here. */
export function startObjectDoneHoldCap(item: ObjectActivityItem, nowMs = currentTimeMs()): void {
  const key = getInboxItemKey(item);
  const hold = objectActivityHolds.get(key);
  if (hold?.until === AWAITING_SEND) objectActivityHolds.set(key, { ...hold, until: nowMs + OBJECT_ACTIVITY_HOLD_MS });
}

export function forgetObjectActivityHold(item: ObjectActivityItem): void {
  objectActivityHolds.delete(getInboxItemKey(item));
}

export function clearObjectActivityHolds(): void {
  objectActivityHolds.clear();
}

/**
 * The conversation rows' rule for a Done or read (task #33), on object rows:
 * the list may be a cached answer older than the write (the server's stale
 * copy), so a row done or read here stays so until it is served with a newer
 * event (a larger `doneFrontierSeq`) or INBOX_LOCAL_MUTATION_HOLD_MS lapses.
 * A done row is left out; a read one shows read, or is left out of an unread
 * list. Returns what that took from the served object counts.
 */
export function applyObjectActivityHolds(
  items: InboxItem[],
  filter: InboxFilter,
  nowMs = currentTimeMs(),
): { items: InboxItem[]; removedCount: number; heldUnreadCount: number; heldMentionUnreadCount: number } {
  if (objectActivityHolds.size === 0) return { items, removedCount: 0, heldUnreadCount: 0, heldMentionUnreadCount: 0 };
  let removedCount = 0;
  let heldUnreadCount = 0;
  let heldMentionUnreadCount = 0;
  const nextItems = items.flatMap((item): InboxItem[] => {
    if (item.kind !== "object") return [item];
    const key = getInboxItemKey(item);
    const hold = objectActivityHolds.get(key);
    if (!hold) return [item];
    if (nowMs > hold.until || compareActivitySeq(item.doneFrontierSeq, hold.seq) > 0) {
      objectActivityHolds.delete(key);
      return [item];
    }
    if (item.unreadCount > 0) heldUnreadCount += 1;
    if (countsInObjectMentionUnread(item, filter, true)) heldMentionUnreadCount += 1;
    if (hold.action === "done" || isUnreadInboxFilter(filter)) {
      removedCount += 1;
      return [];
    }
    return [readInboxItem(item)];
  });
  return { items: nextItems, removedCount, heldUnreadCount, heldMentionUnreadCount };
}

/**
 * Whether an unread object row is one `objectMentionUnreadCount` counts, as
 * far as the client can tell: an unread mention always is; under a Mentions
 * filter every row listed is (it lists only rows with a mention since Done).
 * Elsewhere a row unread since a read mention isn't known to be: the count
 * stays until the next answer, which only the Mentions filters show.
 */
export function countsInObjectMentionUnread(item: InboxItem, filter: InboxFilter, listed: boolean): boolean {
  return item.unreadCount > 0 && (item.hasMention || (listed && (filter === "mentions" || filter === "unread_mentions")));
}
