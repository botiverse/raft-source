/**
 * slock.activity.item_reappeared / slock.activity.done_committed — what
 * happens to an Activity row after the person marks it Done (#proj-o11y:#53:
 * an unread row's Done made the row vanish and then flash back, and a Done
 * called off during its Undo wait sent nothing and left no trace).
 *
 * slock.activity.item_reappeared, one per row a Done had taken out that shows
 * again (or, `marker_null`, is left without a hold that keeps it out):
 *   cause                 calloff_newer_activity (the Undo wait called the
 *                         Done off: a later latestActivitySeq) |
 *                         calloff_frontier_moved (called off with no newer
 *                         activity: a frontier past what the row showed or
 *                         gone, any move on a joint row, or a latestActivitySeq
 *                         that went back; one that only caught up no longer
 *                         calls it off) | suppression_marker_newer (a
 *                         list answer after the write carried a newer marker
 *                         and lifted the store's hold) | marker_null (the row
 *                         had no read-state marker, so no marker hold was
 *                         armed; since #triage:#694 it is held on its exact
 *                         doneFrontierSeq instead) |
 *                         done_failed (the write failed) | undo (the person
 *                         pressed Undo);
 *                         after the write succeeded and the row is listed
 *                         again later (#triage:#656, store/inboxDoneRows.ts,
 *                         once per Done, the last 200 Dones of this tab):
 *                         after_commit_new_message (a latestActivitySeq after
 *                         the one the row had at the write) |
 *                         after_commit_other_device (`activity_done:updated`
 *                         undid the Done, from another tab or device) |
 *                         after_commit_sync_reread (a list load or row
 *                         re-read listed it with neither) | unknown (any other
 *                         change listed it). The person's own Mark as Unread /
 *                         Read in this tab is not reported
 *   row_kind              channel | dm | thread
 *   was_unread_at_click   the row showed unread when Done was pressed
 *   ms_since_click        whole ms from the press to this (after_commit_*:
 *                         still from the press in this tab, not the write;
 *                         only this tab's Dones are remembered, so it is always
 *                         known)
 *   seq_changed           which of the row's seqs differed from the copy taken
 *                         at the press (after_commit_*: at the write): latest (latestActivitySeq) | frontier
 *                         (doneFrontierSeq, or the read-state marker for
 *                         suppression_marker_newer) | both | none
 *   held                  after_commit_* / unknown only: the Done armed a
 *                         hold (false: the row had no read-state marker, and
 *                         since #triage:#694 also no doneFrontierSeq or a
 *                         frontier hold that ended before the write: a
 *                         changed row, a live message, or a write that
 *                         landed past the in-flight bound (10 s from the
 *                         press, 90 s since #triage:#767) with a list answer
 *                         listing the row in between)
 *   hold                  with held=true only: marker (on the read-state
 *                         marker, until a newer one or 90 s) | frontier
 *                         (#triage:#694: no marker, so on the row's exact
 *                         doneFrontierSeq and latest message, until either
 *                         differs, a live message, or 90 s after the write, 10 s before #triage:#767; a frontier-held row listed
 *                         again with seq_changed=none is one that hold was too
 *                         short for)
 *
 * slock.activity.done_committed, one per Done written from the Undo wait:
 *   trigger               toast_closed (its 8 s, or swiped away) | next_row
 *                         (another row's action pushed it out) | page_hidden
 *                         (hidden, left, or the list unmounted) | no_toast (no
 *                         Undo could be offered) | frontier_catch_up (a second
 *                         Done after the write, through a frontier that caught
 *                         up with what the row showed; see inboxStore)
 *   wait_ms               whole ms from the press to the write
 *   row_kind, was_unread_at_click   as above
 *   frontier_caught_up    the row's doneFrontierSeq moved during the wait with
 *                         no newer activity (the case #53 used to call off)
 *
 * Closed sets, booleans and numbers only; no ids, names or seqs.
 */

import { emitWebEvent } from "./webAuthTrace";
import type { WebEventName } from "./webAuthTrace";

/** Narrowed from the registry: dropping a name there stops this compiling. */
type ActivityDoneTraceEventName = Extract<WebEventName, "slock.activity.item_reappeared" | "slock.activity.done_committed">;

export type ActivityReappearCause =
  | "calloff_frontier_moved"
  | "calloff_newer_activity"
  | "suppression_marker_newer"
  | "marker_null"
  | "done_failed"
  | "undo"
  | "after_commit_new_message"
  | "after_commit_other_device"
  | "after_commit_sync_reread"
  | "unknown";

export type ActivityDoneCommitTrigger = "toast_closed" | "next_row" | "page_hidden" | "no_toast" | "frontier_catch_up";

export type ActivitySeqChange = "latest" | "frontier" | "both" | "none";

export type ActivityDoneRowKind = "channel" | "dm" | "thread";

export type ActivityDoneHoldKind = "marker" | "frontier";

type ActivityDoneEmitter = (name: ActivityDoneTraceEventName, attrs: Record<string, unknown>) => void;

let emitter: ActivityDoneEmitter = emitWebEvent;

/** Test seam: observe emissions without coupling to the trace pipeline. */
export function __setActivityDoneEmitterForTest(next: ActivityDoneEmitter | null): void {
  emitter = next ?? emitWebEvent;
}

function wholeMs(ms: number): number {
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
}

function emit(name: ActivityDoneTraceEventName, attrs: Record<string, unknown>): void {
  try {
    emitter(name, attrs);
  } catch {
    // Tracing never affects the Done it describes.
  }
}

export function reportActivityItemReappeared(input: Readonly<{
  cause: ActivityReappearCause;
  rowKind: ActivityDoneRowKind;
  wasUnreadAtClick: boolean;
  msSinceClick: number;
  seqChanged: ActivitySeqChange;
  /** after_commit_* / unknown only; absent on the other causes. */
  held?: boolean;
  /** With held=true only: which hold. */
  hold?: ActivityDoneHoldKind;
}>): void {
  emit("slock.activity.item_reappeared", {
    cause: input.cause,
    row_kind: input.rowKind,
    was_unread_at_click: input.wasUnreadAtClick,
    ms_since_click: wholeMs(input.msSinceClick),
    seq_changed: input.seqChanged,
    ...(input.held === undefined ? {} : { held: input.held }),
    ...(input.hold === undefined ? {} : { hold: input.hold }),
  });
}

export function reportActivityDoneCommitted(input: Readonly<{
  trigger: ActivityDoneCommitTrigger;
  rowKind: ActivityDoneRowKind;
  wasUnreadAtClick: boolean;
  waitMs: number;
  frontierCaughtUp: boolean;
}>): void {
  emit("slock.activity.done_committed", {
    trigger: input.trigger,
    row_kind: input.rowKind,
    was_unread_at_click: input.wasUnreadAtClick,
    wait_ms: wholeMs(input.waitMs),
    frontier_caught_up: input.frontierCaughtUp,
  });
}
