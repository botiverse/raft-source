/**
 * `activity_done:updated` (#triage:#632): the person marked one of their
 * Activity rows Done, or undid it, on one of their devices. Sent to their own
 * room (`user:<id>`) after the write has committed, so their other tabs and
 * devices (and the one that did it: it must be a no-op there) can follow
 * without reloading the list. Carries no content: the row's identity and the
 * Done position only.
 *
 * Applying it to a held row (its id as `GET /api/channels/inbox?ids=` takes
 * it: `rowId`):
 * - done, `position` set: drop the row when its `latestActivitySeq` (an
 *   object row: its `doneFrontierSeq`) <= `position`, as BigInt; greater: a
 *   newer message came after the Done and the row stays.
 * - done, `position` null: drop the row (no newer activity can bring it back
 *   before the next answer: a deleted thread's residue, or an object row Done
 *   through its newest event).
 * - undone: the row is active again; read that one row (`?ids=<rowId>`, an
 *   object row: the next Activity read) and put it back if it is answered.
 * Rows not held: nothing to drop on done; on undone, the row may be inserted.
 * The sync pull (`inbox_row` changes, `conversation` done state) stays the
 * catch-up path for a client that missed the event.
 */
export const ACTIVITY_DONE_UPDATED_EVENT = "activity_done:updated" as const;

/** The Activity row kinds the event names (an `ActivityUnreadScope` rowKind, or an object row). */
export type ActivityDoneRowKind = "channel" | "dm" | "thread" | "task" | "object";

export interface ActivityDoneUpdatedEvent {
  /** The server whose Activity lists the row (the request's server). */
  serverId: string;
  rowKind: ActivityDoneRowKind;
  /** channel / dm: the channelId; thread / task: the threadChannelId; object: the objectId. */
  rowId: string;
  /** object rows only: the registered object kind (`objectKind` on the row). */
  objectKind?: string;
  /** true: marked Done; false: undone (restored to the active list). */
  done: boolean;
  /** done: the Done frontier, a canonical decimal string (see above); undone: null. */
  position: string | null;
}
