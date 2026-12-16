/**
 * Applying a sync `conversation` change's state in place (moved out of
 * socketBridge.ts, which wires it into the bridge's SyncChangesSession, to
 * keep that file under its module-shape line cap while #proj-deploy:#102 adds
 * to it).
 */
import { applyReadStateUpdate } from "./applyReadStateUpdate";
import { compareActivitySeq, useInboxStore } from "./inboxStore";
import { useMessageStore } from "./messageStore";
import { getAcceptedReadState } from "./readStateSync";
import type { SyncConversationState } from "./syncChangesClient";
import { useThreadStore } from "./threadStore";

/**
 * A read this tab can't count from loaded messages: when it reaches the
 * newest activity the conversation's Activity row shows, nothing there is
 * unread any more, so clear it here (sidebar, Activity, followed thread)
 * without reading anything. Otherwise (or with no row to judge by) false.
 */
function clearIfReadCoversRows(channelId: string, readSeq: number): boolean {
  const latest = useInboxStore.getState().conversationLatestReadableSeq(channelId);
  if (latest === null || compareActivitySeq(String(readSeq), latest) < 0) return false;
  // Same guard as applyReadStateUpdate: a followed thread with a newer reply.
  const thread = useThreadStore.getState().followedThreads.find((t) => t.threadChannelId === channelId);
  if (thread?.latestActivitySeq != null && compareActivitySeq(thread.latestActivitySeq, String(readSeq)) > 0) return false;
  useMessageStore.getState().clearUnread(channelId);
  useThreadStore.getState().clearThreadUnreadLocally(channelId);
  return true;
}

/**
 * Patch one conversation from the state a sync change carries (Activity
 * multi-device spec v3 §4.2). False: read the lists again.
 * - read: the same ledger as a realtime `read_state:updated` (one version
 *   counter, so a read seen both ways applies once), then the rows: counted
 *   from loaded messages, or cleared when the read covers them.
 * - done: dropped from Activity when the Done covers the row.
 * - undone, follow: need the row as the server has it (single-row read: next step).
 */
/**
 * Removing a row on another device's Done compares the change's
 * `doneFrontierSeq` with the row's `latestActivitySeq` (inboxStore
 * applyRemoteDone). On since Ray's parity test passed against the real view
 * (#11685; Tenny's condition). Set false to read the lists instead.
 */
const APPLY_REMOTE_DONE_LOCALLY = true;

/** Also run by the Activity Done contract cases (tests/contractCases.activityDone.test.ts, remote_done). */
export function applySyncConversation(serverId: string, channelId: string, state: SyncConversationState): boolean {
  if (state.done?.done === false || state.follow) return false;
  if (state.done && !APPLY_REMOTE_DONE_LOCALLY) return false;
  if (state.read) {
    applyReadStateUpdate({
      serverId,
      scopeId: channelId,
      maxReadSeq: state.read.readSeq,
      readStateVersion: state.read.readStateVersion,
      ...(state.read.markedUnread ? { markedUnread: true as const } : {}),
    });
    // Newer or not (a realtime `read_state:updated` may have brought it
    // first), bring the rows to the read the ledger holds.
    const accepted = getAcceptedReadState(serverId, channelId);
    if (!accepted) return false;
    const projection = useMessageStore.getState().applyReadStateProjection(channelId);
    if (projection.complete) {
      useInboxStore.getState().applyReadStateProjection(channelId, projection);
      useThreadStore.getState().applyReadStateProjection(channelId, projection);
    } else if (!clearIfReadCoversRows(channelId, accepted.maxReadSeq)) {
      return false;
    }
  }
  if (state.done && !useInboxStore.getState().applyRemoteDone(channelId, state.done.doneFrontierSeq)) return false;
  return true;
}
