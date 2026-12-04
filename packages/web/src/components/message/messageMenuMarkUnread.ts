import { useCallback, useContext } from "react";
import { markThreadUnreadFromThread } from "../thread/inboxRowActions";
import { markOpenThreadUnread, OpenThreadContext } from "./threadUnreadHold";

/**
 * Mark Thread as Unread from a message's menu in a channel's or DM's message
 * list (xxchan, #triage:9f2eeecb). The menu of a message in a thread panel has
 * the thread's own Mark Thread as Unread (useEnclosingThreadMarkUnread) and
 * not this one: there the menu acts on the thread.
 *
 * The message's thread, when the person follows it: the thread header ⋯'s
 * Mark as Unread (useOpenThreadMarkUnread). Held unread while that thread is
 * open beside the list (threadUnreadHold); a thread not open gets the same
 * write with no hold, which would otherwise keep the thread from reading when
 * it is next opened.
 *
 * The conversation's own Mark as Unread is not in the message menu (menu
 * order v4, cindyz 2026-11-22): what acts on the channel or DM lives in that
 * conversation's own menu (the sidebar row's).
 */
export interface MessageMenuMarkUnread {
  markThreadUnread: (() => void) | null;
}

export function useMessageMenuMarkUnread({
  topLevel,
  followedThreadChannelId,
  threadOpen,
}: {
  /** A top-level message in an interactive list (not a thread reply, not a read-only projection). */
  topLevel: boolean;
  /** The message's thread channel, when the person follows its thread. */
  followedThreadChannelId: string | null;
  /** Whether the message's thread is the one open beside the list. */
  threadOpen: boolean;
}): MessageMenuMarkUnread {
  const inThreadPanel = useContext(OpenThreadContext) !== null;
  const enabled = topLevel && !inThreadPanel;
  const markThreadUnread = useCallback(() => {
    if (!followedThreadChannelId) return;
    if (threadOpen) markOpenThreadUnread(followedThreadChannelId);
    else void markThreadUnreadFromThread(followedThreadChannelId);
  }, [followedThreadChannelId, threadOpen]);
  return {
    markThreadUnread: enabled && followedThreadChannelId ? markThreadUnread : null,
  };
}
