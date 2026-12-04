/**
 * Which mounted chat owns `currentChannelId` (#triage:#483), and which mounted
 * companion object-window panels (#proj-workspace:#377) are currently viewing a
 * conversation.
 *
 * Main-window ownership hand-back (`ownsMainWindow !== false`): when the
 * current main panel unmounts, hand `currentChannelId` back to the most recent
 * remaining main panel. Companion object windows (`ownsMainWindow === false`)
 * never claim `currentChannelId` and never participate in main hand-back;
 * instead `messageStore` / `companionMessageAutoRead` query `chatReadOwnerRegistry`
 * so live messages auto-read ONLY when their own `ownerDocument` is focused & active.
 *
 * A main panel claiming or leaving a channel also ends Mark as Unread's hold on
 * a channel no main panel shows any more (store/manualUnreadSkip).
 */
import {
  addChatReadOwner,
  findLastMainChatReadOwner,
  hasMainChatReadOwnerForChannel,
  removeChatReadOwner,
} from "./chatReadOwnerRegistry";
import { forgetManualUnreadLeft } from "./manualUnreadSkip";
import type { ChatReadOwner } from "./chatReadOwnerRegistry";
import {
  selectChannelMessageBucket,
  selectChannelWindowMeta,
  useMessageStore,
} from "./messageStore";

export type { ChatReadOwner };

/** Registers a shown chat for `channelId`; the returned function unregisters it. */
export function claimChatReadOwner(
  channelId: string,
  hooks: {
    ownerDocument?: Document;
    ownsMainWindow?: boolean;
    isNearBottom: () => boolean;
    reopen: () => void;
  },
): () => void {
  const defaultDoc = typeof document === "undefined" ? undefined : document;
  const owner: ChatReadOwner = {
    channelId,
    ownerDocument: hooks.ownerDocument ?? defaultDoc,
    ownsMainWindow: hooks.ownsMainWindow ?? true,
    isNearBottom: hooks.isNearBottom,
    reopen: hooks.reopen,
  };
  addChatReadOwner(owner);
  if (owner.ownsMainWindow !== false) forgetManualUnreadLeft();
  return () => {
    if (!removeChatReadOwner(owner)) return;
    if (owner.ownsMainWindow !== false) {
      queueMicrotask(() => handBack(channelId));
      // On the next task, not now: a layout switch unmounts the panel and
      // mounts it again for the same channel, which is not leaving it.
      setTimeout(forgetManualUnreadLeft, 0);
    }
  };
}

function handBack(leftChannelId: string): void {
  const store = useMessageStore.getState();
  if (store.currentChannelId !== leftChannelId) return;
  if (hasMainChatReadOwnerForChannel(leftChannelId)) return;
  const next = findLastMainChatReadOwner();
  if (!next) return;
  const meta = selectChannelWindowMeta(store, next.channelId);
  if (meta.loading || !store.historyFetchedChannels[next.channelId]) {
    // The takeover superseded its load (a latest page still lands on the
    // bucket, but a context or remembered window would not be shown), or live
    // rows left a hole in its list: its cache is not its window, so reopen it.
    next.reopen();
    return;
  }
  useMessageStore.setState({
    currentChannelId: next.channelId,
    messages: selectChannelMessageBucket(store, next.channelId),
    loading: false,
    loadingOlder: meta.loadingOlder,
    loadingNewer: meta.loadingNewer,
    loadingGap: meta.loadingGap ?? false,
    hasMore: meta.hasMore,
    hasNewer: meta.hasNewer,
    hasGap: meta.hasGap ?? false,
    historyLimited: meta.historyLimited,
    contextLoadError: meta.contextLoadError,
    isNearBottom: next.isNearBottom(),
  });
  // What arrived while the other chat held the window is in view now.
  useMessageStore.getState().markCurrentChannelRead();
}
