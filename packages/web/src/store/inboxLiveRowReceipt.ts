/**
 * #244: what a live message did to its listed Activity row (whether its
 * re-read was skipped, and if not why: `X-Raft-Fetch-Refused`).
 */
import type { InboxInsertRefusal, InboxRefreshRefusal } from "@botiverse/raft-shared";
import type { InboxLiveUnread } from "./inboxInPlaceUnread";

/**
 * What a live message did to its listed row (inboxStore receiveThreadReply /
 * receiveChannelMessage): `skipped` its re-read, or not, and why not
 * (`refused`, sent as `X-Raft-Fetch-Refused` with the re-read it asks for).
 */
export type LiveRowReceipt =
  | { skipped: true }
  /** `detail`: why a `not_listed` thread reply was not inserted (inboxThreadInsert.ts, `X-Raft-Fetch-Refused-Detail`). */
  | { skipped: false; refused: InboxRefreshRefusal; detail?: InboxInsertRefusal };

export const LIVE_ROW_SKIPPED: LiveRowReceipt = { skipped: true };

export function liveRowRefused(refused: InboxRefreshRefusal): LiveRowReceipt {
  return { skipped: false, refused };
}

/** A live message's re-read is skipped only if its patch skipped it and the row kept counting; else the first reason it was not. */
export function liveRowReceipt(skipsReread: boolean, kept: boolean, refused: InboxRefreshRefusal | undefined): LiveRowReceipt {
  if (skipsReread && kept) return LIVE_ROW_SKIPPED;
  return liveRowRefused(skipsReread ? "counted_cap" : (refused ?? "patch_incomplete"));
}

/** `message:new` tries the message's thread row and its channel or DM row; at most one is listed, the other says not_listed. */
export function liveMessageReceipt(thread: LiveRowReceipt, channel: LiveRowReceipt): LiveRowReceipt {
  if (thread.skipped || channel.skipped) return LIVE_ROW_SKIPPED;
  return channel.refused === "not_listed" ? thread : channel;
}

/**
 * Why a live message the per-row position rule did not take (a joint row, an
 * unlisted or revived one) re-reads: `not_settled` when the list (or the row's
 * facet) is not settled, else `patch_incomplete`.
 */
export function liveRereadRefusal(live: InboxLiveUnread | undefined, listSettled: boolean): InboxRefreshRefusal {
  return live && !listSettled ? "not_settled" : "patch_incomplete";
}
