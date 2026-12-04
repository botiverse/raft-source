import { create } from "zustand";
import {
  buildWholeMessageQuoteExcerpt,
  serializeInlineQuoteReply,
} from "@botiverse/raft-shared";
import type { ResolvedInlineQuotesMap } from "@botiverse/raft-shared";
import type { QuoteReplyAuthorType, SelectedTextQuoteDetail } from "../../components/message/selectedTextQuote";
import { useMessageStore } from "../../store/messageStore";
import { registerServerReset } from "../../store/serverResetRegistry";

export interface PendingComposerQuote {
  messageId: string;
  authorName: string;
  authorType: QuoteReplyAuthorType;
  excerpt: string;
  isPartial: boolean;
  createdAt: string;
}

export interface CachedQuoteMeta {
  messageId: string;
  authorName: string;
  authorType: QuoteReplyAuthorType;
  createdAt: string;
  isPartial?: boolean;
}

interface ComposerQuoteState {
  /** Legacy single-slot map kept for backwards compatibility with older callers. */
  byChannelId: Record<string, PendingComposerQuote>;
  /** Metadata cache keyed by lowercased 8-char shortId so persisted `drafts[channelId]` hydrate with full UUID + author. */
  metaByShortId: Record<string, CachedQuoteMeta>;
  setPendingQuote: (channelId: string, quote: PendingComposerQuote) => void;
  clearPendingQuote: (channelId: string) => void;
  rememberQuoteMeta: (quote: PendingComposerQuote) => void;
  clearAll: () => void;
}

export const useComposerQuoteStore = create<ComposerQuoteState>((set) => ({
  byChannelId: {},
  metaByShortId: {},
  setPendingQuote: (channelId, quote) =>
    set((state) => {
      const shortId = quote.messageId.slice(0, 8).toLowerCase();
      return {
        byChannelId: { ...state.byChannelId, [channelId]: quote },
        metaByShortId: {
          ...state.metaByShortId,
          [shortId]: {
            messageId: quote.messageId,
            authorName: quote.authorName,
            authorType: quote.authorType,
            createdAt: quote.createdAt,
            isPartial: quote.isPartial,
          },
        },
      };
    }),
  clearPendingQuote: (channelId) =>
    set((state) => {
      if (!(channelId in state.byChannelId)) return state;
      const next = { ...state.byChannelId };
      delete next[channelId];
      return { byChannelId: next };
    }),
  rememberQuoteMeta: (quote) =>
    set((state) => {
      const shortId = quote.messageId.slice(0, 8).toLowerCase();
      return {
        metaByShortId: {
          ...state.metaByShortId,
          [shortId]: {
            messageId: quote.messageId,
            authorName: quote.authorName,
            authorType: quote.authorType,
            createdAt: quote.createdAt,
            isPartial: quote.isPartial,
          },
        },
      };
    }),
  clearAll: () => set({ byChannelId: {}, metaByShortId: {} }),
}));

export function usePendingComposerQuote(channelId: string): PendingComposerQuote | null {
  return useComposerQuoteStore((s) => s.byChannelId[channelId] ?? null);
}

export function setPendingComposerQuote(channelId: string, quote: PendingComposerQuote): void {
  useComposerQuoteStore.getState().setPendingQuote(channelId, quote);
}

export function clearPendingComposerQuote(channelId: string): void {
  useComposerQuoteStore.getState().clearPendingQuote(channelId);
}

export function getPendingComposerQuote(channelId: string): PendingComposerQuote | null {
  return useComposerQuoteStore.getState().byChannelId[channelId] ?? null;
}

export function rememberComposerQuoteMeta(quote: PendingComposerQuote): void {
  useComposerQuoteStore.getState().rememberQuoteMeta(quote);
}

/**
 * Hydrate a `> msg=<refId>` quote block from persisted `drafts[channelId]`:
 * 1. Check in-memory `metaByShortId` (exact metadata from the quote action).
 * 2. Scan loaded `messageStore.channelMessages` (current channel first, then
 *    other loaded buckets so thread roots and page reloads recover real authors
 *    and full UUIDs for click-to-jump).
 * 3. Graceful fallback using `refId` so cold reloads never lose the draft.
 */
export function resolveQuoteMetaForDraft(
  channelId: string,
  refId: string,
  excerpt: string,
  fallbackAuthorName: string,
): PendingComposerQuote {
  const shortId = refId.slice(0, 8).toLowerCase();
  const cached = useComposerQuoteStore.getState().metaByShortId[shortId];
  if (cached) {
    return {
      messageId: cached.messageId,
      authorName: cached.authorName,
      authorType: cached.authorType,
      excerpt,
      isPartial: cached.isPartial ?? true,
      createdAt: cached.createdAt,
    };
  }

  const buckets = useMessageStore.getState().channelMessages;
  const searchOrder = [
    ...(buckets[channelId] ? [buckets[channelId]] : []),
    ...Object.entries(buckets)
      .filter(([cid]) => cid !== channelId)
      .map(([, list]) => list),
  ];
  for (const list of searchOrder) {
    const found = list.find((m) => m.id.toLowerCase().startsWith(shortId));
    if (found) {
      const authorType: QuoteReplyAuthorType =
        found.senderType === "agent" || found.senderType === "external_projection"
          ? found.senderType
          : "user";
      const quote: PendingComposerQuote = {
        messageId: found.id,
        authorName: found.senderName || fallbackAuthorName,
        authorType,
        excerpt,
        isPartial: true,
        createdAt: found.createdAt || "",
      };
      rememberComposerQuoteMeta(quote);
      return quote;
    }
  }

  return {
    messageId: refId,
    authorName: fallbackAuthorName,
    authorType: "user",
    excerpt,
    isPartial: true,
    createdAt: "",
  };
}

export function buildPendingQuoteFromEvent(
  detail: SelectedTextQuoteDetail,
  fallbackAuthorName: string,
): PendingComposerQuote | null {
  const source = detail.source;
  if (!source?.messageId || source.messageId.startsWith("optimistic-")) return null;
  const raw = (detail.rawText ?? "").trim();
  const isPartial = source.isPartial ?? true;
  const excerpt = isPartial ? raw : (buildWholeMessageQuoteExcerpt(raw).excerpt || raw);
  return {
    messageId: source.messageId,
    authorName: source.authorName || fallbackAuthorName,
    authorType: source.authorType ?? "user",
    excerpt,
    isPartial,
    createdAt: source.createdAt ?? new Date().toISOString(),
  };
}

/**
 * Serialize a Composer pending quote directly into the unified Markdown body
 * (`> <excerpt>\n> msg=<8-char-shortId>\n\n<body>`) and build a local
 * optimistic `resolvedQuotes` entry for block `"0"` so the sender sees zero
 * flicker while the server verifies and echoes the message.
 */
export function buildInlineQuoteSendArtifacts(
  pending: PendingComposerQuote | null,
  replyBody: string,
): {
  content: string;
  optimisticResolvedQuotes: ResolvedInlineQuotesMap | undefined;
} {
  if (!pending) {
    return { content: replyBody, optimisticResolvedQuotes: undefined };
  }
  const content = serializeInlineQuoteReply(pending.excerpt, pending.messageId, replyBody);
  return {
    content,
    optimisticResolvedQuotes: {
      "0": {
        messageId: pending.messageId,
        shortId: pending.messageId.slice(0, 8).toLowerCase(),
        author: {
          name: pending.authorName,
          type: pending.authorType,
        },
        createdAt: pending.createdAt,
        isPartial: pending.isPartial,
      },
    },
  };
}

registerServerReset(() => {
  useComposerQuoteStore.getState().clearAll();
});
