/**
 * #triage:#618: a row re-read (inboxRowPosition.ts requestRowInsert) whose
 * answer has a row the loaded Activity list does not show inserts it, rather
 * than the whole list being re-read.
 */
import { currentTimeMs } from "@botiverse/raft-shared";
import type { InboxInsertRefusal, InboxRefreshRefusal, InboxRefreshTrigger } from "@botiverse/raft-shared";
import type { StoreApi } from "zustand";
import { emitStateTransitionTrace } from "../utils/stateTransitionTrace";
import { incrementInboxGroupCounts, touchInboxGroupActivity } from "./inboxGroups";
import { insertedRowIndex } from "./inboxInsertedThreadRow";
import { getInboxItemKey, inboxItemGroupChannelId } from "./inboxItem";
import type { InboxItem, InboxState } from "./inboxStore";
import { isScopeMarkedUnread } from "./markedUnreadStore";
import { registerServerReset } from "./serverResetRegistry";

type ConversationRow = Exclude<InboxItem, { kind: "mention_action" | "object" }>;

/** The inbox store's side of an insert (registered with inboxRowPosition.ts). */
export type RowInsertPort = {
  store: StoreApi<InboxState>;
  listReread: (trigger: InboxRefreshTrigger, refused?: InboxRefreshRefusal, detail?: InboxInsertRefusal) => void;
  /**
   * Why a row re-read's row the list does not show cannot be inserted now, or
   * null: the list not settled for an in-place change (inboxListSettled plain),
   * a list read already asked for, a local Done or read holding the row.
   */
  insertRefusal: (key: string) => InboxInsertRefusal | null;
};

/**
 * #triage:#618: the rows an insert ask (requestRowInsert) got back that the
 * list does not show, after the list's holds: each goes in at its place by
 * time (insertedRowIndex), the totals and the channel facet counted as a list
 * read would. Its client state starts from the row as served (rowPositionStateOf).
 * Not inserted, the list is re-read (not_listed, the cause in the detail):
 * - the list not settled, a list read asked for, a hold on the row, or Mark
 *   as Unread on it (port.insertRefusal; isScopeMarkedUnread);
 * - it sorts below the loaded window and more rows follow (`below_window`);
 * - a joint conversation (`row_joint`: its frontiers are another server's);
 * - more rows follow and its facet counts more rows than are loaded
 *   (`row_loaded`): the row may be one past the window, already in the
 *   totals with an unread not known here. A facet whose rows are all loaded
 *   says the row is new to the list.
 */
export function insertAnsweredRows(port: RowInsertPort, rows: ReadonlyArray<readonly [ConversationRow, InboxRefreshTrigger]>): void {
  for (const [row, trigger] of rows) {
    const state = port.store.getState();
    const key = getInboxItemKey(row);
    const index = insertedRowIndex(state.items, row, state.hasMore);
    const joint = (row.kind === "thread" ? row.parentChannelType : row.channelType) === "joint";
    const refused: InboxInsertRefusal | null = (joint ? "row_joint" : null) ?? port.insertRefusal(key)
      ?? (isScopeMarkedUnread(row.kind === "thread" ? row.threadChannelId : row.channelId) ? "row_held" : null)
      ?? (index === null ? "below_window" : null)
      ?? (state.hasMore && facetHasUnloadedRows(state, row) ? "row_loaded" : null);
    if (refused !== null || index === null) {
      port.listReread(trigger, "not_listed", refused ?? "below_window");
      continue;
    }
    const at = row.kind === "thread" ? row.lastActivityAt : row.lastMessageAt;
    port.store.setState((current) => ({
      items: [...current.items.slice(0, index), row, ...current.items.slice(index)],
      totalUnreadCount: Math.max(0, current.totalUnreadCount + row.unreadCount),
      activeUnreadCount: Math.max(0, current.activeUnreadCount + row.unreadCount),
      groups: touchInboxGroupActivity(incrementInboxGroupCounts(current.groups, [row]), row, at),
      totalCount: current.totalCount + 1,
      allCount: current.allCount === null ? null : current.allCount + 1,
    }));
    emitStateTransitionTrace({
      domain: "inbox",
      event: "activity:row_reread_inserted",
      entityId: key,
      outcome: "applied",
      outcomeDetail: `trigger=${trigger};index=${index};unread=${row.unreadCount};mention=${row.hasMention ? 1 : 0};has_more=${state.hasMore ? 1 : 0}`,
      touched: 1,
      timestamp: currentTimeMs(),
    }, { "inbox.inplace.trigger": trigger, "inbox.inplace.reread": "row_inserted" });
  }
}

/** The row's channel facet counts more rows than the loaded list has in it (a listed facet's rows may be past the window). */
function facetHasUnloadedRows(state: InboxState, row: ConversationRow): boolean {
  return groupHasUnloadedRows(state, inboxItemGroupChannelId(row));
}

/** The channel facet `groupId` counts more rows than the loaded list has in it; false when the facet is not listed. */
export function groupHasUnloadedRows(state: Pick<InboxState, "groups" | "items">, groupId: string | null): boolean {
  const group = state.groups.find((candidate) => candidate.channelId === groupId);
  if (!group) return false;
  if (uncertainFacets.has(group.channelId)) return true;
  return group.count > state.items.filter((item) => inboxItemGroupChannelId(item) === groupId).length;
}

/**
 * Facets a frame insert added a row to without counting it
 * (inboxThreadInsert.ts: more rows follow and the facet is listed, so the row
 * may be one the count already has). Their count may be short by it, even
 * after that row leaves the list (a Done takes it off the count), so such a
 * facet is taken as having rows past the window (a list read decides) until
 * a server reset: only ever more reads.
 */
const uncertainFacets = new Set<string>();

export function noteUncertainFacet(groupId: string): void {
  uncertainFacets.add(groupId);
}

registerServerReset(() => uncertainFacets.clear());
