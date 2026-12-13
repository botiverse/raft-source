/**
 * Whether a workspace tab's channel is still this person's to read, for the
 * tabs whose object lives in a channel (a task's, a thread's): their one
 * can't-open look (TabHost's TabUnavailable) follows the channel's access
 * mark (channelAccessLoss), live, as the channel page does.
 */
import { useEffect, useRef } from "react";

import { checkChannelAccess, useChannelAccessLossStore } from "../store/channelAccessLoss";
import { useChannelStore } from "../store/channelStore";
import { useServerStore } from "../store/serverStore";
import { findStoredChannel } from "../store/storedChannel";

/**
 * A tab's channel (a task's, a thread's) is no longer this person's to read
 * (QA T4, F4: removed from a private channel while the tab is open): the
 * app's mark of it (channelAccessLoss, `lost` or `unavailable`), set once the
 * server refuses the channel. The stores keep what they had (the task, the
 * thread's replies), so without this the tab went on showing it until a
 * reload.
 */
export function useTabChannelLost(parentChannelId: string | null): boolean {
  return useChannelAccessLossStore((s) => !!parentChannelId && (s.lost[parentChannelId] === true || s.unavailable[parentChannelId] === true));
}

/**
 * Keeps the mark true while the tab is open (a task's or a thread's Provider). A removal marks
 * the channel through the sync's scope change, which a reconnect without a
 * sync cursor never replays; it reloads the channel list instead. So the tab
 * asks the server itself (checkChannelAccess: a refusal marks it lost, a
 * readable answer clears either mark) when its channel's row drops out of
 * the person's list, and, as the lost channel page does, each time it comes
 * on screen marked, so a mark that is over (re-added) doesn't stick. A tab
 * opened on a channel the loaded list doesn't have (after a reload, the
 * removal already past) asks once too: nothing drops out then, and a thread
 * reads its replies through its own conversation, never refused.
 */
export function useTabChannelAccessWatch(parentChannelId: string | null, visible: boolean, openSeq: number): void {
  // A list reload drops the row; no event of the person's says so (the reload is the app's own).
  // oxlint-disable-next-line react-doctor/no-event-handler -- see above
  const listed = useChannelStore((s) => !!findStoredChannel(s, parentChannelId));
  const wasListed = useRef({ listed, serverEpoch: useServerStore.getState().serverEpoch });
  useEffect(() => {
    const was = wasListed.current;
    const { serverEpoch } = useServerStore.getState();
    wasListed.current = { listed, serverEpoch };
    // Not a server switch: its reset empties every list (loading again) before the shell moves the tabs to the new
    // scope, and the check would ask the new server about the old one's channel.
    if (!was.listed || listed || !parentChannelId || was.serverEpoch !== serverEpoch || useChannelStore.getState().loading) return;
    void checkChannelAccess(parentChannelId);
  }, [listed, parentChannelId]);
  const loading = useChannelStore((s) => s.loading);
  const askedUnlisted = useRef<string | null>(null);
  useEffect(() => {
    if (loading || listed || !parentChannelId || askedUnlisted.current === parentChannelId) return;
    askedUnlisted.current = parentChannelId;
    void checkChannelAccess(parentChannelId);
  }, [listed, loading, parentChannelId]);
  useEffect(() => {
    if (!visible || !parentChannelId) return;
    const { lost, unavailable } = useChannelAccessLossStore.getState();
    // TabState.visible: the shell tells a module of being on screen only through it (tabModule.ts).
    // oxlint-disable-next-line react-doctor/no-event-handler -- see above
    if (lost[parentChannelId] || unavailable[parentChannelId]) void checkChannelAccess(parentChannelId);
  }, [openSeq, parentChannelId, visible]);
}
