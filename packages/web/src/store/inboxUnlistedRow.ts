/**
 * #triage:#618: a live message (`message_new`) or thread reply
 * (`thread_reply`) whose row the loaded Activity list does not show
 * (`not_listed`) re-read the whole list; one the row already shows
 * (`repeat`) did too. Together they were about half of the desktop full
 * reloads (AndyLok, #triage:7b10083e).
 * - `repeat` (flag on or off): nothing is read. The row already shows the
 *   message, and the first delivery's own read (or its skipped one) stands
 *   for it (the two deliveries of a reply, `message:new` and `thread:updated`).
 * - `not_listed`, with `inbox_row_position_v1` on: that one row is asked for (`?ids=`, the same trigger) and
 *   inserted from the answer (inboxRowPosition.ts requestRowInsert,
 *   inboxRowInsert.ts); an answer without it is not this person's row (a
 *   channel or DM message is asked again first, for the view's lag; a thread
 *   reply is not, its `thread:updated` decides the thread's row).
 * The list is re-read as before, with its refusal, when a row read cannot
 * help: another server's frame, a joint conversation (its frontiers are in
 * another server's seq space), the list not the settled plain All list, a
 * list read already asked for, a local Done or read hold or Mark as Unread on
 * the row, or a row the frame placed below the loaded window.
 */
import { currentTimeMs } from "@botiverse/raft-shared";
import type { InboxInsertRefusal } from "@botiverse/raft-shared";
import { emitStateTransitionTrace } from "../utils/stateTransitionTrace";
import type { LiveRowReceipt } from "./inboxInPlaceUnread";
import type { ThreadUpdatedFrame } from "./inboxInsertedThreadRow";
import { ROW_INSERT_RETRIES, requestRowInsert, rowPositionOn } from "./inboxRowPosition";
import { hasInboxLocalRowHold, inboxBackgroundRefreshPending, inboxListSettled, useInboxStore } from "./inboxStore";
import { isScopeMarkedUnread } from "./markedUnreadStore";
import type { Message } from "./messageStore";
import { useServerStore } from "./serverStore";

/** Insert refusals a row read cannot change (the same guard would refuse the answer's row). */
const LIST_REREAD_KEPT: ReadonlySet<InboxInsertRefusal> = new Set(["other_server", "flag_off", "not_settled", "read_pending", "row_held", "below_window"]);

type UnlistedTrigger = "message_new" | "thread_reply";

/**
 * After the in-place patch refused `message`'s row (`receipt`): true when its
 * row is handled without a list re-read (a repeat, or the row asked for
 * alone). `serverId`: the server the frame came on (null: the current one).
 */
export function askUnlistedRow(message: Message, trigger: UnlistedTrigger, receipt: LiveRowReceipt, serverId: string | null = null): boolean {
  if (receipt.skipped) return false;
  const scopeId = message.channelId;
  if (!scopeId) return false;
  if (receipt.refused === "repeat") {
    traceAsk(scopeId, trigger, "repeat");
    return true;
  }
  const current = useServerStore.getState().current?.id ?? null;
  if ((serverId !== null && serverId !== current) || !rowPositionOn(current)) return false;
  const context = message.conversationContext;
  if (context?.channelType === "joint" || context?.parentChannelType === "joint") return false;
  if (receipt.refused !== "not_listed" || (receipt.detail && LIST_REREAD_KEPT.has(receipt.detail))) return false;
  if (!inboxListSettled(useInboxStore.getState(), true) || inboxBackgroundRefreshPending()) return false;
  if (["thread", "channel", "dm"].some((kind) => hasInboxLocalRowHold(`${kind}:${scopeId}`)) || isScopeMarkedUnread(scopeId)) return false;
  const thread = context?.channelType === "thread" || context?.channelType === "task" || trigger === "thread_reply";
  requestRowInsert(scopeId, trigger, thread ? ROW_INSERT_RETRIES : 0);
  traceAsk(scopeId, trigger, "row_insert");
  return true;
}

function traceAsk(scopeId: string, trigger: UnlistedTrigger, reread: "repeat" | "row_insert"): void {
  emitStateTransitionTrace({
    domain: "inbox", event: "activity:unlisted_row_asked", entityId: scopeId, outcome: reread === "repeat" ? "noop" : "applied",
    outcomeDetail: `trigger=${trigger};reread=${reread}`, touched: reread === "row_insert" ? 1 : 0, timestamp: currentTimeMs(),
  }, { "inbox.inplace.trigger": trigger, "inbox.inplace.reread": reread });
}

/** `thread:updated`'s side (socketBridge, after skipUnfollowedThreadReread and askFollowUnknownRow kept the re-read). */
export function askUnlistedThreadRow(frame: ThreadUpdatedFrame, receipt: LiveRowReceipt, serverId: string | null): boolean {
  const reply = frame.latestReply;
  if (!serverId || !reply || reply.channelId !== frame.threadChannelId) return false;
  return askUnlistedRow(reply, "thread_reply", receipt, serverId);
}

/**
 * A `dm:new` used to re-read the whole Activity list, the top
 * full-reload trigger on desktop (AndyLok, #triage:7b10083e). The server
 * sends it beside every message in a DM (after its `message:new`) and when a
 * DM is opened, with the channel id only, so the frame cannot build a row:
 * - the DM's row is listed: nothing more; its `message:new` patched the row or
 *   asked its own read (the row re-read, or the list with its refusal);
 * - not listed: that one row is asked for (`?ids=`, trigger `dm_new`) and
 *   inserted from the answer (inboxRowPosition.ts requestRowInsert); an answer
 *   without it is asked again (ROW_INSERT_RETRIES), then it is not this
 *   person's row (a DM with no activity for them) and nothing more is read.
 * The list is re-read as before (`dm_new`) when the flag
 * (`inbox_row_position_v1`) is off for the server, or the list is not settled
 * for an in-place change (inboxListSettled plain). A list
 * never loaded is read as before too.
 */
/** True when the DM's Activity row is handled without a list re-read. */
export function askNewDmRow(channelId: string): boolean {
  if (!rowPositionOn(useServerStore.getState().current?.id ?? null)) return false;
  const inbox = useInboxStore.getState();
  const listed = inbox.items.some((item) => (item.kind === "dm" || item.kind === "channel") && item.channelId === channelId);
  if (!listed && !inboxListSettled(inbox, true)) return false;
  if (!listed) requestRowInsert(channelId, "dm_new");
  emitStateTransitionTrace({
    domain: "inbox", event: "activity:dm_new_row", entityId: `dm:${channelId}`, outcome: listed ? "noop" : "applied",
    outcomeDetail: `trigger=dm_new;listed=${listed ? 1 : 0}`, touched: listed ? 0 : 1, timestamp: currentTimeMs(),
  }, { "inbox.inplace.trigger": "dm_new", "inbox.inplace.reread": listed ? "listed" : "row_insert" });
  return true;
}
