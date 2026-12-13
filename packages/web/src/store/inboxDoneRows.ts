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
// A Done on a row with no read-state marker (marker_null) arms no marker hold;
// since #triage:#694 the store holds it on its exact doneFrontierSeq
// instead (`hold: "frontier"`), and with no frontier either (an older
// server), or once that hold has ended before the write, not at all. Such a row is kept apart (`unheldDoneRows`) until its
// write, then remembered the same way, so a later relist of it is reported
// too: `held` says whether any hold was armed, `hold` which one.
import { currentTimeMs } from "@botiverse/raft-shared";
import { compareActivitySeq } from "./activitySeq";
import { getInboxItemKey } from "./inboxItem";
import { registerServerReset } from "./serverResetRegistry";
import type { InboxItem, MarkDoneOptions } from "./inboxStore";
import { reportActivityDoneCommitted, reportActivityItemReappeared } from "../utils/activityDoneTrace";
import type { ActivityDoneHoldKind, ActivityDoneRowKind } from "../utils/activityDoneTrace";

type ConversationRow = Extract<InboxItem, { kind: "channel" | "dm" | "thread" }>;

type DoneRow = {
  latestActivitySeq: string | null;
  joint: boolean;
  rowKind: ActivityDoneRowKind;
  wasUnread: boolean;
  clickedAtMs: number;
};

const doneRows = new Map<string, DoneRow>();

// Dones with no marker hold armed (marker_null), until their write succeeds or fails.
// A separate map, not a `held` flag on doneRows: everything that reads
// doneRows (inboxDoneMarkerOnlyCaughtUp's frontier catch-up re-Done and
// suppression_marker_newer, forgetInboxDoneRow when the store lifts a hold)
// is about an armed hold, and never sees these. Only noteInboxDoneCommitted
// reads it, to carry the row into committedDones. Not cleared with doneRows
// when the suppression window lapses: an unheld Done opens no window, so a list
// answer while its write is in flight would wipe it. Capped instead (a write
// that never commits, e.g. superseded, leaves its entry until the cap or the
// row's next Done), and cleared on server reset.
const unheldDoneRows = new Map<string, DoneRow>();

type CommittedDone = DoneRow & { doneFrontierSeq: string | null; otherDeviceCleared: boolean; hold: ActivityDoneHoldKind | null };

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
registerServerReset(() => {
  committedDones.clear();
  unheldDoneRows.clear();
});

/**
 * markDone's write for `item` succeeded. A held row is remembered only while
 * its hold is still armed (doneRows): a hold a list answer lifted while the
 * write was in flight was reported suppression_marker_newer, or lapsed with
 * the row shown already. A row with no marker (reported marker_null) is
 * remembered with `hold: "frontier"` when its frontier hold is still armed at
 * the write (`frontierHeld`), else `held: false`.
 */
export function noteInboxDoneCommitted(key: string, item: ConversationRow, frontierHeld = false): void {
  committedDones.delete(key);
  const unheld = unheldDoneRows.get(key);
  unheldDoneRows.delete(key);
  const held = doneRows.get(key);
  const done = held ?? unheld;
  if (!done) return;
  const hold: ActivityDoneHoldKind | null = held ? "marker" : frontierHeld ? "frontier" : null;
  const { latestActivitySeq, joint, rowKind, wasUnread, clickedAtMs } = done;
  committedDones.set(key, { latestActivitySeq, joint, rowKind, wasUnread, clickedAtMs, doneFrontierSeq: item.doneFrontierSeq ?? null, otherDeviceCleared: false, hold });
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
      held: done.hold !== null,
      ...(done.hold === null ? {} : { hold: done.hold }),
    });
  }
}

/**
 * markDone armed its hold for `item`: `marker`, on its read-state marker;
 * `frontier` (#triage:#694), the row had no marker and is held on its exact
 * doneFrontierSeq; null, neither. `shown`: the row as pressed.
 */
export function noteInboxDoneRow(key: string, item: ConversationRow, shown: InboxItem, clickedAtMs: number, hold: ActivityDoneHoldKind | null): void {
  const earlier = doneRows.get(key);
  doneRows.delete(key);
  unheldDoneRows.delete(key);
  // A frontier catch-up Dones again for the same press: the row it passes is the re-read one, so keep the press's.
  const wasUnread = earlier?.clickedAtMs === clickedAtMs ? earlier.wasUnread : activityRowWasUnread(shown);
  const joint = item.kind === "thread" ? item.parentChannelType === "joint" : item.channelType === "joint";
  const row: DoneRow = { latestActivitySeq: item.latestActivitySeq, joint, rowKind: item.kind, wasUnread, clickedAtMs };
  if (hold !== "marker") {
    reportActivityItemReappeared({ cause: "marker_null", rowKind: item.kind, wasUnreadAtClick: wasUnread, msSinceClick: currentTimeMs() - clickedAtMs, seqChanged: "none" });
    unheldDoneRows.set(key, row);
    if (unheldDoneRows.size > MAX_COMMITTED_DONES) unheldDoneRows.delete(unheldDoneRows.keys().next().value!);
    return;
  }
  doneRows.set(key, row);
}

export function reportInboxDoneFailed(item: ConversationRow, shown: InboxItem, clickedAtMs: number): void {
  const key = getInboxItemKey(item);
  const earlier = doneRows.get(key);
  unheldDoneRows.delete(key);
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
