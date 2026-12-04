// The row as it showed when this tab wrote its Done (markDone), kept beside
// the store's Done hold (#proj-o11y:#53). It tells a read-state marker that
// only caught up with what the row showed from newer activity, and feeds the
// Activity Done trace (utils/activityDoneTrace.ts). A Done another tab or
// device wrote (inboxDoneEvent) has none. Keys are getInboxItemKey's.
//
// After the write (#triage:#656) the row is remembered past that hold too
// (`committedDones`, the newest MAX_COMMITTED_DONES), so a Done row that shows
// in the list again later is reported once (after_commit_* / unknown), with the
// change that listed it. Tracing only: nothing here changes what the list shows.
import { currentTimeMs } from "@botiverse/raft-shared";
import { compareActivitySeq } from "./activitySeq";
import { getInboxItemKey } from "./inboxItem";
import { registerServerReset } from "./serverResetRegistry";
import type { InboxItem, MarkDoneOptions } from "./inboxStore";
import { reportActivityDoneCommitted, reportActivityItemReappeared } from "../utils/activityDoneTrace";
import type { ActivityDoneRowKind } from "../utils/activityDoneTrace";

type ConversationRow = Extract<InboxItem, { kind: "channel" | "dm" | "thread" }>;

type DoneRow = {
  latestActivitySeq: string | null;
  joint: boolean;
  rowKind: ActivityDoneRowKind;
  wasUnread: boolean;
  clickedAtMs: number;
};

const doneRows = new Map<string, DoneRow>();

type CommittedDone = DoneRow & { doneFrontierSeq: string | null; otherDeviceCleared: boolean };

/** This tab's written Dones, oldest first; the oldest is dropped past the cap. */
export const MAX_COMMITTED_DONES = 200;
const committedDones = new Map<string, CommittedDone>();

/**
 * The change a reappearing row came in with (inboxUnreadFlipTrace's tag):
 * `list_read`, a list load or row re-read; `user_action`, the person's own
 * Mark as Unread / Read (not reported); `other`, anything else.
 */
export type InboxDoneRowChange = "list_read" | "user_action" | "other";

/** The trace's row kind: conversation rows only (mention and object rows are not traced). */
export function activityDoneRowKind(item: InboxItem): ActivityDoneRowKind | null {
  return item.kind === "channel" || item.kind === "dm" || item.kind === "thread" ? item.kind : null;
}

export function activityRowWasUnread(item: InboxItem): boolean {
  return (item.kind === "channel" || item.kind === "dm" || item.kind === "thread") && item.unreadCount > 0;
}

export function forgetInboxDoneRow(key: string): void {
  doneRows.delete(key);
}

export function clearInboxDoneRows(): void {
  doneRows.clear();
}

// Server switch / reset: forget this tab's written Dones too (the hold's own clear runs on its cap as well, so not there).
registerServerReset(() => committedDones.clear());

/**
 * markDone's write for `item` succeeded. Remembered only while its hold is
 * still armed (doneRows): a row with no marker was reported marker_null, and a
 * hold a list answer lifted while the write was in flight was reported
 * suppression_marker_newer, or lapsed with the row shown already.
 */
export function noteInboxDoneCommitted(key: string, item: ConversationRow): void {
  committedDones.delete(key);
  const done = doneRows.get(key);
  if (!done) return;
  committedDones.set(key, { ...done, doneFrontierSeq: item.doneFrontierSeq ?? null, otherDeviceCleared: false });
  if (committedDones.size > MAX_COMMITTED_DONES) committedDones.delete(committedDones.keys().next().value!);
}

/**
 * `activity_done:updated` for these keys from another tab or device: an undo
 * (`done` false) marks a later relist after_commit_other_device; a Done again
 * clears that.
 */
export function noteInboxDoneEventElsewhere(keys: readonly string[], done: boolean): void {
  for (const key of keys) {
    const row = committedDones.get(key);
    if (row) row.otherDeviceCleared = !done;
  }
}

/**
 * A store change: report each conversation row this tab wrote a Done for that
 * `next` lists and `previous` did not, once per Done. Cause, in order: newer
 * activity than the row had at the write (after_commit_new_message); the Done
 * undone from another tab or device (after_commit_other_device); a list load
 * or row re-read listing it with neither (after_commit_sync_reread);
 * otherwise unknown.
 */
export function reportInboxDoneRowsReappeared(previous: readonly InboxItem[], next: readonly InboxItem[], change: InboxDoneRowChange): void {
  if (committedDones.size === 0 || previous === next) return;
  let before: Set<string> | null = null;
  for (const row of next) {
    if (row.kind !== "channel" && row.kind !== "dm" && row.kind !== "thread") continue;
    const key = getInboxItemKey(row);
    const done = committedDones.get(key);
    if (!done) continue;
    before ??= new Set(previous.map(getInboxItemKey));
    if (before.has(key)) continue;
    committedDones.delete(key);
    if (change === "user_action") continue;
    const latest = compareActivitySeq(row.latestActivitySeq, done.latestActivitySeq) > 0;
    const frontier = (row.doneFrontierSeq ?? null) !== done.doneFrontierSeq;
    reportActivityItemReappeared({
      cause: latest ? "after_commit_new_message"
        : done.otherDeviceCleared ? "after_commit_other_device"
          : change === "list_read" ? "after_commit_sync_reread"
            : "unknown",
      rowKind: done.rowKind,
      wasUnreadAtClick: done.wasUnread,
      msSinceClick: currentTimeMs() - done.clickedAtMs,
      seqChanged: latest && frontier ? "both" : latest ? "latest" : frontier ? "frontier" : "none",
    });
  }
}

/**
 * markDone armed its hold for `item` (`held`: false when the row had no
 * read-state marker, so nothing holds it out). `shown`: the row as pressed.
 */
export function noteInboxDoneRow(key: string, item: ConversationRow, shown: InboxItem, clickedAtMs: number, held: boolean): void {
  const earlier = doneRows.get(key);
  doneRows.delete(key);
  // A frontier catch-up Dones again for the same press: the row it passes is the re-read one, so keep the press's.
  const wasUnread = earlier?.clickedAtMs === clickedAtMs ? earlier.wasUnread : activityRowWasUnread(shown);
  if (!held) {
    reportActivityItemReappeared({ cause: "marker_null", rowKind: item.kind, wasUnreadAtClick: wasUnread, msSinceClick: currentTimeMs() - clickedAtMs, seqChanged: "none" });
    return;
  }
  const joint = item.kind === "thread" ? item.parentChannelType === "joint" : item.channelType === "joint";
  doneRows.set(key, { latestActivitySeq: item.latestActivitySeq, joint, rowKind: item.kind, wasUnread, clickedAtMs });
}

export function reportInboxDoneFailed(item: ConversationRow, shown: InboxItem, clickedAtMs: number): void {
  const key = getInboxItemKey(item);
  const earlier = doneRows.get(key);
  committedDones.delete(key); // a failed catch-up re-Done: reported here, not again as after_commit_*
  const wasUnread = earlier?.clickedAtMs === clickedAtMs ? earlier.wasUnread : activityRowWasUnread(shown);
  reportActivityItemReappeared({ cause: "done_failed", rowKind: item.kind, wasUnreadAtClick: wasUnread, msSinceClick: currentTimeMs() - clickedAtMs, seqChanged: "none" });
}

/**
 * A held row came back with a newer read-state marker. True: no newer activity
 * than the row showed when it was Done, so its frontier only caught up (the row
 * was patched in place and the Done written before the re-read brought the
 * frontier): the Done covered less than the person saw and the server keeps
 * the row active. The caller keeps it out, and `markDone` (after this answer
 * is applied) Dones it again through the frontier it has now. Only while the
 * new frontier and marker are no further than the row showed (the list reads
 * them apart from the display seq, so they can run ahead of it: activity not
 * shown yet), the row has a frontier (an older server's would make the server
 * pick one at its latest), and it is not joint (its display seq is in another
 * domain than its frontier). False: the row shows (traced as
 * suppression_marker_newer when this tab wrote the Done).
 */
export function inboxDoneMarkerOnlyCaughtUp(
  key: string,
  item: ConversationRow,
  markDone: (item: InboxItem, options: MarkDoneOptions) => unknown,
): boolean {
  const done = doneRows.get(key);
  if (!done) return false;
  const newerActivity = compareActivitySeq(item.latestActivitySeq, done.latestActivitySeq) > 0;
  const shown = done.latestActivitySeq;
  const covered = (seq: string | null | undefined) => typeof seq === "string" && compareActivitySeq(seq, shown) <= 0;
  if (!done.joint && shown !== null && !newerActivity && covered(item.doneFrontierSeq) && covered(item.readStateLatestActivitySeq)) {
    queueMicrotask(() => {
      reportActivityDoneCommitted({ trigger: "frontier_catch_up", rowKind: done.rowKind, wasUnreadAtClick: done.wasUnread, waitMs: currentTimeMs() - done.clickedAtMs, frontierCaughtUp: true });
      void markDone(item, { accepted: item, clickedAtMs: done.clickedAtMs });
    });
    return true;
  }
  reportActivityItemReappeared({
    cause: "suppression_marker_newer",
    rowKind: done.rowKind,
    wasUnreadAtClick: done.wasUnread,
    msSinceClick: currentTimeMs() - done.clickedAtMs,
    seqChanged: newerActivity ? "both" : "frontier",
  });
  doneRows.delete(key);
  committedDones.delete(key); // reported here: not again when the list shows it
  return false;
}
