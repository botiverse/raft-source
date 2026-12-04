/**
 * The idle prefetch's answers into the message store, and their removal
 * (navigation/idleUnreadPrefetch.ts; the rules in idlePrefetchedPages.ts).
 */
import { LATEST_PAGE_LIMIT } from "./channelPageQuery";
import type { TakenRead } from "./heldRead";
import { rememberIdlePrefetchedPage, setIdlePrefetchedPageDropper } from "./idlePrefetchedPages";
import type { IdlePrefetchedPageExtras } from "./idlePrefetchedPages";
import { withLiveRowsAfter } from "./messagePagePrefetch";
import { reuseUnchangedMessages } from "./messageReuse";
import { selectChannelWindowMeta, useMessageStore } from "./messageStore";
import type { Message } from "./messageStore";
import { isReceiverPrivateIngressContextCurrent } from "./receiverPrivateIngress";
import { coerceWireMessageSeqs } from "./wireMessageSeq";

function maxSeq(messages: readonly Message[]): number {
  return Math.max(0, ...messages.map((message) => message.seq || 0));
}

/**
 * The idle prefetch's answer for a conversation's latest page: kept as that
 * conversation's fetched page, so opening it is a re-visit (loadMessages
 * shows it and refreshes it). Only the bucket, its window meta and the
 * fetched mark change: nothing is read or marked read, no unread count is
 * projected, and the thread summaries and hidden history wait for the open.
 * Not kept when the conversation was opened or fetched meanwhile, or the read
 * was for someone else. Returns whether it was kept.
 */
export function applyIdlePrefetchedLatestPage(channelId: string, data: unknown, read: Pick<TakenRead, "ingressContext" | "seqAtSend">): boolean {
  const state = useMessageStore.getState();
  if (state.historyFetchedChannels[channelId] || state.currentChannelId === channelId) return false;
  const meta = selectChannelWindowMeta(state, channelId);
  if (meta.loading) return false;
  const page = (data ?? {}) as { messages?: Message[] } & IdlePrefetchedPageExtras;
  if (!Array.isArray(page.messages) || !isReceiverPrivateIngressContextCurrent(read.ingressContext)) return false;
  const coerced = coerceWireMessageSeqs(page.messages);
  const bucket = state.channelMessages[channelId];
  const msgs = reuseUnchangedMessages(bucket, withLiveRowsAfter(coerced, bucket, read.seqAtSend));
  useMessageStore.setState((current) => ({
    channelMessages: { ...current.channelMessages, [channelId]: msgs },
    historyFetchedChannels: { ...current.historyFetchedChannels, [channelId]: true },
    channelWindowMeta: {
      ...current.channelWindowMeta,
      [channelId]: {
        ...selectChannelWindowMeta(current, channelId),
        loading: false, loadingOlder: false, loadingNewer: false, loadingGap: false, hasGap: false, hasNewer: false,
        hasMore: coerced.length >= LATEST_PAGE_LIMIT, historyLimited: page.historyLimited === true, contextLoadError: null,
      },
    },
  }));
  rememberIdlePrefetchedPage(channelId, {
    pageMaxSeq: maxSeq(coerced),
    extras: { threadSummariesByParentMessageId: page.threadSummariesByParentMessageId, historyLimited: page.historyLimited, hiddenHistory: page.hiddenHistory },
    ingressContext: read.ingressContext,
  });
  return true;
}

// A kept page not opened in time: its rows go (live rows newer than it stay) and it is no longer fetched history.
setIdlePrefetchedPageDropper((channelId, page) => {
  useMessageStore.setState((state) => {
    if (state.currentChannelId === channelId) return state;
    const live = (state.channelMessages[channelId] ?? []).filter((message) => (message.seq ?? 0) > page.pageMaxSeq);
    const { [channelId]: _rows, ...otherMessages } = state.channelMessages;
    const { [channelId]: _meta, ...otherMeta } = state.channelWindowMeta;
    const { [channelId]: _fetched, ...otherFetched } = state.historyFetchedChannels;
    return {
      channelMessages: live.length > 0 ? { ...otherMessages, [channelId]: live } : otherMessages,
      channelWindowMeta: otherMeta,
      historyFetchedChannels: otherFetched,
    };
  });
});
