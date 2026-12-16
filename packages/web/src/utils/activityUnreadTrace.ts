/**
 * slock.activity.unread_state_flipped — an Activity row's unread state
 * changed without the person asking for it on that row (#proj-o11y:#53:
 * artin saw rows that should be unread show read and flip back, and rows
 * opened (so read) turn unread again, needing several opens). One event per
 * listed conversation row whose unread state (unreadCount > 0) differs
 * between two store states; rows that enter or leave the list are not flips.
 * Mark as Read / Unread / Read all from Activity's row, menu or swipe is the
 * person's own act and is not reported; a sidebar Mark as Read is local_read,
 * and the read-state echo of a mark made outside the list is realtime_event. Store side: store/inboxUnreadFlipTrace.ts.
 *
 * Fields (closed sets, booleans and numbers; no ids, names or seqs):
 *   direction         to_unread | to_read
 *   source            what changed the store: in_place_patch (a live
 *                     message patched the listed row) | background_reread (a
 *                     re-read the app asked for by itself: after a live
 *                     message, a catch-up, a row re-read) | list_refresh (a
 *                     list load: opening Activity, a filter, a pull, a
 *                     reconnect) | realtime_event (a read-state, Done or
 *                     thread event from another tab, device or the server) |
 *                     local_projection (this tab re-counted the conversation
 *                     from its loaded messages against the read cursor it
 *                     holds: a message load, a live message, a gap sync) |
 *                     local_read (a read in this tab outside Activity's list:
 *                     the conversation open in chat read a message as it
 *                     came, a thread read, this tab's read saved) | open_read
 *                     (opening the row from Activity read it) | unknown
 *   cause             open_read_reverted (to_unread on a row opened in this
 *                     tab, with no activity newer than it had when opened) |
 *                     newer_activity (the row's latestActivitySeq moved past
 *                     what it was before this change) | none
 *   row_kind          channel | dm | thread
 *   ms_since_open     whole ms since the row was last opened in this tab;
 *                     absent when it was not opened since the page loaded
 *   seq_changed       which of the row's seqs this change moved: latest
 *                     (latestActivitySeq) | marker (readStateLatestActivitySeq)
 *                     | both | none
 *   unread_before / unread_after   unread counts, capped at UNREAD_COUNT_CAP
 *   flips_in_change   rows this one change flipped (a read-all elsewhere flips
 *                     many); at most MAX_FLIP_EVENTS_PER_CHANGE are reported
 *   joint             a joint conversation's row (a joint channel, or a thread
 *                     under one). Its seqs are the global messages.seq, as a
 *                     plain row's, and `cause` is judged by seq the same way;
 *                     its served display pair can point at a different message
 *                     than the storage-latest one (quiet lines, pre-mute, a
 *                     zero-reply parent) (#raft-architecture:#67, Tenny 6943c809)
 *
 * Each flip is also sent as `slock.state.transition` (bisect tier, the
 * family that may carry a row id), event `activity:unread_flip`, entityId the
 * row's inbox key, as `activity:inplace_check` (position_audit) carries it:
 * store/inboxUnreadFlipTrace.ts.
 */

import { emitWebEvent } from "./webAuthTrace";
import type { WebEventName } from "./webAuthTrace";
import type { ActivityDoneRowKind, ActivitySeqChange } from "./activityDoneTrace";

type UnreadFlipEventName = Extract<WebEventName, "slock.activity.unread_state_flipped">;

export type ActivityUnreadFlipSource =
  | "in_place_patch"
  | "background_reread"
  | "list_refresh"
  | "realtime_event"
  | "local_projection"
  | "local_read"
  | "open_read"
  | "unknown";

export type ActivityUnreadFlipCause = "open_read_reverted" | "newer_activity" | "none";

export type ActivityUnreadSeqChange = Exclude<ActivitySeqChange, "frontier"> | "marker";

export const UNREAD_COUNT_CAP = 100;

type Emitter = (name: UnreadFlipEventName, attrs: Record<string, unknown>) => void;

let emitter: Emitter = emitWebEvent;

/** Test seam: observe emissions without coupling to the trace pipeline. */
export function __setActivityUnreadEmitterForTest(next: Emitter | null): void {
  emitter = next ?? emitWebEvent;
}

const whole = (value: number, cap: number) => (Number.isFinite(value) ? Math.min(cap, Math.max(0, Math.round(value))) : 0);

export function reportActivityUnreadFlipped(input: Readonly<{
  direction: "to_unread" | "to_read";
  source: ActivityUnreadFlipSource;
  cause: ActivityUnreadFlipCause;
  rowKind: ActivityDoneRowKind;
  msSinceOpen: number | null;
  seqChanged: ActivityUnreadSeqChange;
  unreadBefore: number;
  unreadAfter: number;
  flipsInChange: number;
  joint: boolean;
}>): void {
  try {
    emitter("slock.activity.unread_state_flipped", {
      direction: input.direction,
      source: input.source,
      cause: input.cause,
      row_kind: input.rowKind,
      ...(input.msSinceOpen === null ? {} : { ms_since_open: whole(input.msSinceOpen, Number.MAX_SAFE_INTEGER) }),
      seq_changed: input.seqChanged,
      unread_before: whole(input.unreadBefore, UNREAD_COUNT_CAP),
      unread_after: whole(input.unreadAfter, UNREAD_COUNT_CAP),
      flips_in_change: whole(input.flipsInChange, 10_000),
      joint: input.joint,
    });
  } catch {
    // Tracing never affects the list it describes.
  }
}
