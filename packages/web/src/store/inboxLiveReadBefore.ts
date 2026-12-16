/**
 * The shared rule's "a live message at or below the row's read seq" on web's
 * legacy live patch (#raft-architecture:#67, contract cases
 * `live_at_or_below_read_seq_*`): the scope's accepted read state (a read from
 * another device, `read_state:updated`, can land before the message's
 * `message:new`) already covers the message, so it neither counts nor lights
 * the @ (inboxInPlaceUnread.ts liveUnreadFields). Not after a Mark as Unread
 * (the accepted state is marked unread): a late message counts (the shared
 * rule's ceiling). Also the drift check's `;read_before=1`.
 */
import { inboxItemChannelId } from "./inboxItem";
import type { InboxItem } from "./inboxStore";
import type { Message } from "./messageStore";
import { getAcceptedReadState } from "./readStateSync";
import { useServerStore } from "./serverStore";

export function liveMessageReadBefore(row: InboxItem | string, message: Pick<Message, "seq">): boolean {
  const scopeId = typeof row === "string" ? row : inboxItemChannelId(row);
  if (!scopeId || typeof message.seq !== "number") return false;
  const read = getAcceptedReadState(useServerStore.getState().current?.id, scopeId);
  return !!read && !read.markedUnread && message.seq <= read.maxReadSeq;
}
