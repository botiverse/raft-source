import { useServerStore } from "./serverStore";
import { useMessageStore } from "./messageStore";
import { useThreadStore } from "./threadStore";
import { useInboxStore } from "./inboxStore";
import { compareActivitySeq } from "./activitySeq";
import { noteInPlaceReadState } from "./inboxInPlaceUnread";
import { foldLedgerReadByPosition } from "./inboxRowPosition";
import { inboxItemChannelId } from "./inboxItem";
import { consumeReadStateUpdate } from "./readStateSync";
import type { ReadStateUpdate } from "./readStateSync";
import { withInboxUnreadSource } from "./inboxUnreadFlipTrace";
import { isReadWriteIdentityCurrent } from "./receiverPrivateIngress";
import type { InboxUnreadSource } from "./inboxUnreadFlipTrace";

/**
 * A read state from the server (socket, sync change, a read's own answer)
 * into the read ledger and every view projected from it. `source` tags the
 * Activity rows it flips (inboxUnreadFlipTrace): realtime_event unless this
 * tab's own read made it.
 */
export function applyReadStateUpdate(update: ReadStateUpdate, source: InboxUnreadSource = "realtime_event") {
  withInboxUnreadSource(source, () => applyAcceptedUpdate(update));
}

/** Run `work` as a read-state event from the server: the Activity rows it re-projects are realtime_event. */
export function asReadStateEvent<T>(work: () => T): T {
  return withInboxUnreadSource("realtime_event", work);
}

/**
 * #triage:#682: a read-all's answer (`POST /channels/:id/read-all`, this
 * person's own read) moves the read ledger now, not when its
 * `read_state:updated` echo arrives. Until then every re-count of the
 * conversation (a message load, a live message, a gap sync) counted the
 * messages this read covered against the old cursor and turned the opened row
 * unread again; a missed echo, or a read that changed nothing on the server
 * (no echo at all), left it so. Versioned like any update: an older answer
 * than the ledger holds is ignored, and the echo of this one is then a no-op.
 * A residue-only answer (no read seq), or one for a server or person this tab
 * no longer shows, moves nothing.
 */
export function applyReadAllAck(
  sentAs: { serverId: string | null; serverEpoch: number; principalId: string | null },
  scopeId: string,
  payload: { maxReadSeq?: unknown; seq?: unknown; readStateVersion?: unknown } | null | undefined,
): void {
  if (!sentAs.serverId || !isReadWriteIdentityCurrent(sentAs)) return;
  const maxReadSeq = payload?.maxReadSeq ?? payload?.seq;
  const readStateVersion = payload?.readStateVersion;
  if (!scopeId || !isReadPosition(maxReadSeq) || !isReadPosition(readStateVersion)) return;
  applyReadStateUpdate({ serverId: sentAs.serverId, scopeId, maxReadSeq, readStateVersion }, "local_read");
}

function isReadPosition(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function applyAcceptedUpdate(update: ReadStateUpdate) {
  const currentServerId = useServerStore.getState().current?.id;
  if (update.serverId !== currentServerId) return;
  if (consumeReadStateUpdate(update) !== "accepted") return;
  if (!update.markedUnread) noteInPlaceReadState(update.scopeId);
  // #244 (flag on): the Activity row's read seq, which an answer computed before this read must not get past.
  foldLedgerReadByPosition(update.scopeId);
  const projection = useMessageStore.getState().applyReadStateProjection(update.scopeId);
  if (!projection.complete) {
    // This tab cannot count the thread's unread from loaded replies (read in
    // another tab, Activity "mark all read"); use the server's count so the
    // channel "N new" badge does not keep a stale number.
    const latest = useThreadStore.getState().followedThreads
      .find((thread) => thread.threadChannelId === update.scopeId)?.latestActivitySeq;
    // A read-all zero describes its captured frontier, not a newer reply this
    // tab already knows about. Loaded windows project that reply above; an
    // unloaded thread must not erase it just because the zero receipt is late.
    const hasNewerActivity = latest != null && BigInt(latest) > BigInt(update.maxReadSeq);
    if (update.unreadCount !== undefined && !(update.unreadCount === 0 && hasNewerActivity)) {
      useThreadStore.getState().applyServerThreadUnread(update.scopeId, update.unreadCount);
    }
    clearActivityRowReadThrough(update);
    return;
  }
  useInboxStore.getState().applyReadStateProjection(update.scopeId, projection);
  useThreadStore.getState().applyReadStateProjection(update.scopeId, projection);
}

/**
 * A read this tab cannot project (the conversation's messages are not loaded
 * here: read on another device or tab) still clears its Activity row when it
 * covers the row's latest message: nothing after the read point is left to
 * count. Covered = the row's read-state frontier (the cursor's seq domain; the
 * display seq of a zero-reply thread is its parent's) and its display seq,
 * which a live reply advances, are both at or below the read. A row with a
 * newer message, or a read the server says leaves some unread, keeps its
 * count for the re-read.
 */
function clearActivityRowReadThrough(update: ReadStateUpdate): void {
  if (update.markedUnread || (update.unreadCount ?? 0) > 0) return;
  const row = useInboxStore.getState().items.find((item) =>
    item.kind !== "mention_action" && item.kind !== "object" && inboxItemChannelId(item) === update.scopeId);
  if (!row || row.kind === "mention_action" || row.kind === "object") return;
  const readSeq = String(update.maxReadSeq);
  const covered = (seq: string | null | undefined) => seq != null && compareActivitySeq(seq, readSeq) <= 0;
  if (!covered(row.readStateLatestActivitySeq) || !covered(row.latestActivitySeq)) return;
  useInboxStore.getState().applyReadStateProjection(update.scopeId, {
    unreadCount: 0, hasMention: false, firstUnreadMessageId: null, firstMentionMessageId: null, complete: true,
    // Covered above: the read is through the row's activity, so its zero is proven through the read.
    readSeq: update.maxReadSeq,
  });
}
