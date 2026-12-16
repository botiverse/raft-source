/**
 * #triage:#632: `activity_done:updated` (shared ActivityDoneUpdatedEvent),
 * sent to this person's own room after they marked an Activity row Done, or
 * undid it, on any of their devices. Applied to that one row, never by
 * reading the list again:
 * - done: the row leaves Activity when the Done covers it (applyDoneEvent:
 *   its latestActivitySeq, an object row's doneFrontierSeq, at or below the
 *   Done position), held against a lagging list answer as a Done clicked here
 *   is. Newer activity keeps it. On the device that did it the row is already
 *   gone: a no-op.
 * - undone: this device's Done hold on the row is released; a conversation
 *   row the list does not show is asked for alone (`GET /api/channels/inbox?ids=`,
 *   `X-Raft-Fetch-Reason: position_reread`, trigger `row_undone`) and inserted
 *   from the answer (inboxRowPosition requestRowInsert, #triage:#618), only on
 *   the plain All list when no list read is due; otherwise the next list read
 *   shows it. An object row comes back with the `activity:changed` read its
 *   undo also sends.
 * Another server's event, or a payload that is not one, is ignored. The sync
 * pull (`conversation` done state, `inbox_row` changes) stays the catch-up
 * for a device that missed the event.
 */
import { currentTimeMs } from "@botiverse/raft-shared";
import type { ActivityDoneUpdatedEvent } from "@botiverse/raft-shared";
import { emitStateTransitionTrace } from "../utils/stateTransitionTrace";
import { dropActivityUnreadRowsIf, keptActivityUnreadRow } from "./activityUnreadSnapshot";
import { noteInboxDoneEventElsewhere } from "./inboxDoneRows";
import { getInboxItemKey, inboxItemChannelId } from "./inboxItem";
import { forgetObjectActivityHold, holdObjectActivity } from "./inboxObjectActivityHolds";
import { requestRowInsert } from "./inboxRowPosition";
import {
  compareActivitySeq,
  forgetInboxLocalDoneSuppression,
  inboxBackgroundRefreshPending,
  inboxListSettled,
  rememberInboxLocalDoneSuppression,
  useInboxStore,
} from "./inboxStore";
import type { ActivityPersistedItem, InboxItem, ObjectActivityItem } from "./inboxStore";
import { isScopeMarkedUnread } from "./markedUnreadStore";
import { useServerStore } from "./serverStore";

/** The row an `activity_done:updated` names. */
type DoneEventRow =
  | { rowKind: "channel" | "dm" | "thread" | "task"; rowId: string }
  | { rowKind: "object"; rowId: string; objectKind: string };

/** The keys the row may be listed under (getInboxItemKey). */
function rowKeys(row: DoneEventRow): string[] {
  if (row.rowKind === "object") return [`object:${row.objectKind}:${row.rowId}`];
  return row.rowKind === "thread" || row.rowKind === "task" ? [`thread:${row.rowId}`] : [`channel:${row.rowId}`, `dm:${row.rowId}`];
}

/**
 * Done: drop the row when the Done covers it (its latestActivitySeq, an object
 * row's doneFrontierSeq, <= `position`; a null position: always), from the
 * list and the Unread list's kept rows, held as a Done clicked here is
 * (inboxStore's Done suppression / object hold) so a list answer from a lagging
 * view cannot bring it back. On the device that did it the row is already gone.
 */
function applyDoneEvent(row: DoneEventRow, position: string | null): "dropped" | "newer" | "joint" | "not_listed" {
  const covers = (seq: string | null | undefined) => position === null || (typeof seq === "string" && compareActivitySeq(seq, position) <= 0);
  const keys = rowKeys(row);
  const ofRow = (item: InboxItem) => keys.includes(getInboxItemKey(item));
  const listed = useInboxStore.getState().items.filter(ofRow);
  const kept = keys.map(keptActivityUnreadRow).filter((item): item is InboxItem => item !== undefined);
  const shown = listed.length > 0 ? listed : kept;
  if (shown.length === 0) return "not_listed";
  const objects = shown.filter((item): item is ObjectActivityItem => item.kind === "object");
  const conversations = shown.filter((item): item is ActivityPersistedItem => item.kind !== "object" && item.kind !== "mention_action" && inboxItemChannelId(item) === row.rowId);
  // A joint conversation's latestActivitySeq is this server's display seq, the
  // Done position the storage one: not comparable here; the sync pull decides.
  if (conversations.some((item) => (item.kind === "thread" ? item.parentChannelType : item.channelType) === "joint")) return "joint";
  // Activity after what the Done covered keeps the row (the reopen rule).
  if (!objects.every((item) => covers(item.doneFrontierSeq)) || !conversations.every((item) => covers(item.latestActivitySeq))) return "newer";
  for (const item of objects) holdObjectActivity(item, "done");
  for (const item of conversations) rememberInboxLocalDoneSuppression(item);
  dropActivityUnreadRowsIf(ofRow);
  for (const item of listed) useInboxStore.getState().removeItem(item);
  return "dropped";
}

/** Undone: forget this device's Done hold on the row, so an answer may show it again. True when it is listed already. */
function releaseDoneHold(row: DoneEventRow): boolean {
  if (row.rowKind === "object") forgetObjectActivityHold({ kind: "object", objectKind: row.objectKind, objectId: row.rowId } as ObjectActivityItem);
  else if (row.rowKind === "thread" || row.rowKind === "task") forgetInboxLocalDoneSuppression({ kind: "thread", threadChannelId: row.rowId } as ActivityPersistedItem);
  else for (const kind of ["channel", "dm"] as const) forgetInboxLocalDoneSuppression({ kind, channelId: row.rowId } as ActivityPersistedItem);
  const keys = rowKeys(row);
  return useInboxStore.getState().items.some((item) => keys.includes(getInboxItemKey(item)));
}

const ROW_KINDS = new Set(["channel", "dm", "thread", "task", "object"]);
const CANONICAL_SEQ = /^[1-9][0-9]*$/;

function parseDoneEvent(payload: unknown): (ActivityDoneUpdatedEvent & { row: DoneEventRow }) | null {
  if (!payload || typeof payload !== "object") return null;
  const event = payload as Partial<ActivityDoneUpdatedEvent>;
  if (typeof event.serverId !== "string" || typeof event.rowId !== "string" || event.rowId === "") return null;
  if (typeof event.rowKind !== "string" || !ROW_KINDS.has(event.rowKind) || typeof event.done !== "boolean") return null;
  if (event.position !== null && (typeof event.position !== "string" || !CANONICAL_SEQ.test(event.position))) return null;
  if (!event.done && event.position !== null) return null;
  let row: DoneEventRow;
  if (event.rowKind === "object") {
    if (typeof event.objectKind !== "string" || event.objectKind === "") return null;
    row = { rowKind: "object", rowId: event.rowId, objectKind: event.objectKind };
  } else {
    row = { rowKind: event.rowKind, rowId: event.rowId };
  }
  return { ...(event as ActivityDoneUpdatedEvent), row };
}

export function handleActivityDoneUpdated(payload: unknown): void {
  const event = parseDoneEvent(payload);
  if (!event || event.serverId !== (useServerStore.getState().current?.id ?? null)) return;
  noteInboxDoneEventElsewhere(rowKeys(event.row), event.done); // trace only: an undo makes a later relist after_commit_other_device (#triage:#656)
  let outcome: string;
  if (event.done) {
    outcome = applyDoneEvent(event.row, event.position);
  } else if (releaseDoneHold(event.row)) {
    outcome = "listed";
  } else if (event.row.rowKind === "object") {
    outcome = "object_list_read";
  } else if (!inboxListSettled(useInboxStore.getState(), true) || inboxBackgroundRefreshPending() || isScopeMarkedUnread(event.rowId)) {
    outcome = "not_settled";
  } else {
    requestRowInsert(event.rowId, "row_undone");
    outcome = "row_insert";
  }
  emitStateTransitionTrace({
    domain: "inbox",
    event: event.done ? "activity:done_event" : "activity:undone_event",
    entityId: `${event.rowKind}:${event.rowId}`,
    outcome: outcome === "dropped" || outcome === "row_insert" ? "applied" : "noop",
    outcomeDetail: `row_kind=${event.rowKind};result=${outcome}`,
    touched: outcome === "dropped" || outcome === "row_insert" ? 1 : 0,
    timestamp: currentTimeMs(),
  }, { "inbox.inplace.trigger": event.done ? "activity_done" : "row_undone" });
}
