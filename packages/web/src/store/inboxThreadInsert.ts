/**
 * #244 (formerly flag inbox_row_position_v1): a `thread:updated` for a thread
 * with no row in the loaded Activity list inserts the row it can build
 * (inboxInsertedThreadRow.ts) instead of re-reading the list. For
 * anything this client cannot decide, and the list re-reads as before
 * (`X-Raft-Fetch-Refused: not_listed`):
 * - another server than the frame's, a reply gap (replies may be missed: for
 *   a thread not listed, the frame's reply count is not the entry's plus one);
 * - a list not settled for an in-place change (inboxListSettled plain: a
 *   first window accepted, not the saved page, no read in flight, the plain
 *   All list newest first; a filter, facet, scope or search cannot say
 *   whether the row is theirs), or a list read already asked for (its answer
 *   stands for the row, as before);
 * - a local Done or read still holding the row, a Mark as Unread on it;
 * - a thread not followed here (isThreadFollowed), or anything the row
 *   would need that is not known (see buildInsertedThreadRow);
 * - a row whose time sorts below the loaded window (insertedRowIndex).
 *
 * An inserted row is the per-row rule's from then on: its state is the
 * followed entry's position with this reply applied above it (a repeat of the
 * reply, on `message:new`, changes nothing; a lagging answer adds it back).
 * It is a live move (#raft-architecture:#66, shared activityRowLeftOut): a
 * first-window answer that leaves it out before delivering its position is
 * the read model's lag and says nothing about it: the row is kept and re-read
 * (`catch_up_retry`, scope row), and the row read decides: one that leaves it
 * out removes it (mergeAnswerByPosition, applyRowAnswer). The stale-list
 * bound is only a fallback (LIVE_MOVED_KEEP_MS).
 * It is noted for the drift check (`inbox.inplace.reread=inserted`,
 * `row_existed=false`), audited as the rule's applied rows are, and counted
 * once (`activity:live_row_inserted`), since it sends no read.
 */
import { currentTimeMs } from "@botiverse/raft-shared";
import type { InboxInsertRefusal } from "@botiverse/raft-shared";
import { emitStateTransitionTrace } from "../utils/stateTransitionTrace";
import { incrementInboxGroupCounts, hasInboxGroup, touchInboxGroupActivity } from "./inboxGroups";
import { noteInPlaceRow, noteInsertedRowSeq } from "./inboxInPlaceUnread";
import type { InboxLiveUnread } from "./inboxInPlaceUnread";
import { LIVE_ROW_SKIPPED } from "./inboxLiveRowReceipt";
import type { LiveRowReceipt } from "./inboxLiveRowReceipt";
import { buildInsertedThreadRow, insertedRowIndex } from "./inboxInsertedThreadRow";
import { noteUncertainFacet } from "./inboxRowInsert";
import type { ThreadUpdatedFrame } from "./inboxInsertedThreadRow";
import { auditLiveApplied, keepRowState } from "./inboxRowPosition";
import { hasInboxLocalRowHold, inboxBackgroundRefreshPending, inboxListSettled, useInboxStore } from "./inboxStore";
import { notFollowedRefusal } from "./inboxUnfollowedThreadReply";
import { isScopeMarkedUnread } from "./markedUnreadStore";
import { useChannelStore } from "./channelStore";
import { useMessageStore } from "./messageStore";
import { peopleActivityRowsOn } from "./quietLine";
import { useServerStore } from "./serverStore";
import { isThreadFollowed, useThreadStore } from "./threadStore";
import type { FollowedThread } from "./threadStore";

/**
 * After receiveThreadReply (`receipt`): its `not_listed` becomes a skipped
 * re-read when the row is inserted; any other receipt, and every fallback,
 * is returned as it came. `followed`: the followed-thread entry before this
 * frame updated it; `serverId`: the server the frame came on.
 */
export function receiveUnlistedThreadReply(
  frame: ThreadUpdatedFrame,
  followed: FollowedThread | undefined,
  live: InboxLiveUnread | undefined,
  replyGap: boolean,
  receipt: LiveRowReceipt,
  serverId: string | null,
): LiveRowReceipt {
  if (receipt.skipped || receipt.refused !== "not_listed") return receipt;
  // Each fallback says which guard refused (X-Raft-Fetch-Refused-Detail), so the main one can be fixed.
  const refuse = (detail: InboxInsertRefusal): LiveRowReceipt => ({ ...receipt, detail });
  if (!live) return refuse("no_live");
  if (replyGap) return refuse("reply_gap");
  if (!serverId || serverId !== (useServerStore.getState().current?.id ?? null)) return refuse("other_server");
  const state = useInboxStore.getState();
  if (!inboxListSettled(state, true)) return refuse("not_settled");
  if (inboxBackgroundRefreshPending()) return refuse("read_pending");
  const key = `thread:${frame.threadChannelId}`;
  if (hasInboxLocalRowHold(key) || isScopeMarkedUnread(frame.threadChannelId)) return refuse("row_held");
  if (!isThreadFollowed(useThreadStore.getState(), frame.parentMessageId)) return refuse(notFollowedRefusal(frame));
  const parentChannelId = frame.latestReply?.conversationContext?.parentChannelId;
  const channels = useChannelStore.getState();
  const parent = channels.channels.find((channel) => channel.id === parentChannelId) ?? channels.dmChannels.find((channel) => channel.id === parentChannelId);
  const built = buildInsertedThreadRow({ frame, live, followed, parent, viewerId: useMessageStore.getState().currentUserId, peopleActivityRows: peopleActivityRowsOn() });
  if ("refused" in built) return refuse(`row_${built.refused}`);
  const { row } = built;
  const index = insertedRowIndex(state.items, row, state.hasMore);
  if (index === null) return refuse("below_window");
  const message = frame.latestReply!;
  // New to the list unless more rows follow and its channel's group is listed: then it may be one past
  // the loaded window, which the totals already count (its earlier unread, followed.unreadCount, included).
  const known = state.hasMore && hasInboxGroup(state.groups, row);
  const baseline = known ? followed?.unreadCount ?? 0 : 0;
  const unreadDelta = row.unreadCount - baseline;
  // A live move (#raft-architecture:#66): a first-window answer that leaves it out is silent on it, until
  // an answer delivers this position (inboxRowPosition.ts mergeAnswerByPosition).
  keepRowState(frame.threadChannelId, { ...built.state, liveMovedSeq: row.latestActivitySeq! }, baseline);
  noteInsertedRowSeq(frame.threadChannelId, row.latestActivitySeq!);
  if (known) noteUncertainFacet(row.parentChannelId); // #triage:#618: its facet's count may be short by it
  noteInPlaceRow(row, live, message, "inserted");
  useInboxStore.setState((current) => ({
    items: [...current.items.slice(0, index), row, ...current.items.slice(index)],
    totalUnreadCount: Math.max(0, current.totalUnreadCount + unreadDelta),
    activeUnreadCount: Math.max(0, current.activeUnreadCount + unreadDelta),
    groups: touchInboxGroupActivity(known ? current.groups : incrementInboxGroupCounts(current.groups, [row]), row, message.createdAt),
    ...(known ? {} : { totalCount: current.totalCount + 1, allCount: current.allCount === null ? null : current.allCount + 1 }),
  }));
  emitStateTransitionTrace({
    domain: "inbox",
    event: "activity:live_row_inserted",
    entityId: key,
    outcome: "applied",
    outcomeDetail: `trigger=thread_reply;index=${index};unread=${row.unreadCount};mention=${row.hasMention ? 1 : 0};counts=${live.counts ? 1 : 0};has_more=${state.hasMore ? 1 : 0};known=${known ? 1 : 0}`,
    touched: 1,
    timestamp: currentTimeMs(),
  }, { "inbox.inplace.trigger": "thread_reply", "inbox.inplace.reread": "inserted" });
  auditLiveApplied(frame.threadChannelId, row);
  return LIVE_ROW_SKIPPED;
}
