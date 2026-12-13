import { create } from "zustand";
import { hasSameConversationQuoteRef } from "@botiverse/raft-shared";
import type { ResolvedInlineQuotesMap } from "@botiverse/raft-shared";
import api from "../api/client";
import { useServerStore } from "./serverStore";
import { registerServerReset } from "./serverResetRegistry";

const MAX_HYDRATED_ENTRIES = 250;

interface ResolvedQuotesHydrationState {
  byKey: Record<string, ResolvedInlineQuotesMap>;
  /**
   * The same answer's `quoteStatuses` (slock#18101; read only by
   * components/message/quoteBlockStatus.ts), kept as sent. Absent when the
   * server sent none.
   */
  statusesByKey: Record<string, unknown>;
  /**
   * The same answer's `content`, when it differs from the copy the client
   * holds: the server writes a whole quote's current words into it, and a
   * room broadcast's copy has only placeholders where the words go (#64).
   */
  contentByKey: Record<string, string>;
  /** Keys whose answer is on its way: a quote not resolved yet draws an empty frame meanwhile, not "unavailable". */
  pendingByKey: Record<string, true>;
  setEntry: (key: string, map: ResolvedInlineQuotesMap, extra?: { statuses?: unknown; content?: string }) => void;
  clearKey: (key: string) => void;
  clearAll: () => void;
}

const inFlightKeys = new Set<string>();
/**
 * The words each key's message last had, as the latest call named them: an
 * answer is for the words its request was sent for, and only stands while
 * the message still has them.
 */
const latestContentByKey = new Map<string, string>();
/** Calls that came while a request for the same key was out: asked again, forced, once it lands. */
const rerunByKey = new Map<string, { id: string; content?: string | null }>();
const MAX_TRACKED_CONTENT = 500;

function noteLatestContent(key: string, content: string): string | undefined {
  const previous = latestContentByKey.get(key);
  latestContentByKey.delete(key);
  latestContentByKey.set(key, content);
  if (latestContentByKey.size > MAX_TRACKED_CONTENT) {
    const oldest = latestContentByKey.keys().next().value;
    if (oldest !== undefined && !inFlightKeys.has(oldest)) latestContentByKey.delete(oldest);
  }
  return previous;
}

/** Drops an answer's content and statuses (its resolvedQuotes stay until the next answer replaces them). */
function dropAnsweredContent(key: string): void {
  const state = useResolvedQuotesHydrationStore.getState();
  if (!(key in state.contentByKey) && !(key in state.statusesByKey)) return;
  useResolvedQuotesHydrationStore.setState((current) => {
    const nextContent = { ...current.contentByKey };
    delete nextContent[key];
    const nextStatuses = { ...current.statusesByKey };
    delete nextStatuses[key];
    return { contentByKey: nextContent, statusesByKey: nextStatuses };
  });
}

function hydrationKey(serverId: string | null | undefined, messageId: string): string {
  return `${serverId ?? ""}:${messageId}`;
}

export const useResolvedQuotesHydrationStore = create<ResolvedQuotesHydrationState>((set) => ({
  byKey: {},
  statusesByKey: {},
  contentByKey: {},
  pendingByKey: {},
  setEntry: (key, map, extra) =>
    set((state) => {
      const keys = Object.keys(state.byKey);
      const kept = keys.length >= MAX_HYDRATED_ENTRIES && !(key in state.byKey)
        ? keys.slice(keys.length - MAX_HYDRATED_ENTRIES + 1)
        : keys;
      const next: Record<string, ResolvedInlineQuotesMap> = Object.fromEntries(kept.map((k) => [k, state.byKey[k]!]));
      next[key] = map;
      const nextStatuses: Record<string, unknown> = {};
      const nextContent: Record<string, string> = {};
      for (const k of kept) {
        if (k in state.statusesByKey) nextStatuses[k] = state.statusesByKey[k];
        if (k in state.contentByKey) nextContent[k] = state.contentByKey[k]!;
      }
      if (extra?.statuses !== undefined) nextStatuses[key] = extra.statuses;
      else delete nextStatuses[key];
      if (extra?.content !== undefined) nextContent[key] = extra.content;
      else delete nextContent[key];
      return { byKey: next, statusesByKey: nextStatuses, contentByKey: nextContent };
    }),
  clearKey: (key) =>
    set((state) => {
      if (!(key in state.byKey) && !(key in state.statusesByKey) && !(key in state.contentByKey)) return state;
      const next = { ...state.byKey };
      delete next[key];
      const nextStatuses = { ...state.statusesByKey };
      delete nextStatuses[key];
      const nextContent = { ...state.contentByKey };
      delete nextContent[key];
      return { byKey: next, statusesByKey: nextStatuses, contentByKey: nextContent };
    }),
  clearAll: () => {
    inFlightKeys.clear();
    latestContentByKey.clear();
    rerunByKey.clear();
    set({ byKey: {}, statusesByKey: {}, contentByKey: {}, pendingByKey: {} });
  },
}));

export function useHydratedResolvedQuotes(messageId: string): ResolvedInlineQuotesMap | undefined {
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const key = hydrationKey(serverId, messageId);
  return useResolvedQuotesHydrationStore((s) => s.byKey[key]);
}

/** The hydrated answer's `content` for this message, when it differs from the copy the client held. */
export function useHydratedQuoteContent(messageId: string): string | undefined {
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const key = hydrationKey(serverId, messageId);
  return useResolvedQuotesHydrationStore((s) => s.contentByKey[key]);
}

/** Whether this message's `resolved-quotes` answer is on its way. */
export function useQuoteHydrationPending(messageId: string): boolean {
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const key = hydrationKey(serverId, messageId);
  return useResolvedQuotesHydrationStore((s) => s.pendingByKey[key] === true);
}

function setPending(key: string, pending: boolean): void {
  useResolvedQuotesHydrationStore.setState((state) => {
    if ((state.pendingByKey[key] === true) === pending) return state;
    const next = { ...state.pendingByKey };
    if (pending) next[key] = true;
    else delete next[key];
    return { pendingByKey: next };
  });
}

/** The hydrated answer's `quoteStatuses` for this message, as sent (quoteBlockStatus.ts reads it). */
export function useHydratedQuoteStatuses(messageId: string): unknown {
  const serverId = useServerStore((s) => s.current?.id ?? null);
  const key = hydrationKey(serverId, messageId);
  return useResolvedQuotesHydrationStore((s) => s.statusesByKey[key]);
}

/**
 * Hydrate per-viewer `resolvedQuotes` for a message received over real-time
 * Socket.IO (`message:new`, `thread:updated`, or `message:updated`).
 *
 * Room-wide WebSocket broadcasts intentionally NEVER carry `resolvedQuotes`
 * because history windows and visibility differ per viewer (Joint channels,
 * Free vs Pro, guests). Instead, when a live message contains `> msg=<id>`,
 * this helper fetches `GET /api/messages/:messageId/resolved-quotes` under
 * the viewer's own session and stores the verified map without mutating room
 * broadcasts.
 */
export function hydrateLiveMessageResolvedQuotes(
  message: {
    id: string;
    content?: string | null;
    resolvedQuotes?: ResolvedInlineQuotesMap;
  },
  options?: { force?: boolean },
): void {
  if (!message.id || message.id.startsWith("optimistic-")) return;
  const content = message.content ?? "";
  const { current, serverEpoch } = useServerStore.getState();
  const serverId = current?.id ?? null;
  if (!serverId) return;

  const key = hydrationKey(serverId, message.id);
  // The message's own words changed (its author edited it): an answer for the
  // old words must not stand in for the new ones, not even while a request
  // sent for the old ones is still out (it is dropped when it lands, below).
  const previousContent = noteLatestContent(key, content);
  if (previousContent !== undefined && previousContent !== content) dropAnsweredContent(key);

  if (!hasSameConversationQuoteRef(content)) {
    if (options?.force) {
      useResolvedQuotesHydrationStore.getState().clearKey(key);
    }
    return;
  }

  if (!options?.force && message.resolvedQuotes && Object.keys(message.resolvedQuotes).length > 0) return;
  if (!options?.force && key in useResolvedQuotesHydrationStore.getState().byKey) return;
  if (inFlightKeys.has(key)) {
    // A forced call (the message or one it quotes changed), or new words, asks
    // again once the request out lands: that one may be answered from before the change.
    if (options?.force || previousContent !== content) rerunByKey.set(key, { id: message.id, content: message.content });
    return;
  }

  inFlightKeys.add(key);
  setPending(key, true);
  void api
    .get<{ resolvedQuotes?: ResolvedInlineQuotesMap; quoteStatuses?: unknown; content?: unknown }>(
      `/messages/${encodeURIComponent(message.id)}/resolved-quotes`,
    )
    .then(({ data }) => {
      if (useServerStore.getState().serverEpoch !== serverEpoch) return;
      if (useServerStore.getState().current?.id !== serverId) return;
      // Its words changed while this was asked: the answer is for the old ones (the rerun asks for the new).
      if (latestContentByKey.get(key) !== content) return;
      const map = data?.resolvedQuotes ?? {};
      const answered = typeof data?.content === "string" && data.content !== content ? data.content : undefined;
      useResolvedQuotesHydrationStore.getState().setEntry(key, map, { statuses: data?.quoteStatuses, content: answered });
    })
    .catch(() => {
      // Degrade silently to plain blockquote on network/404/visibility failure.
    })
    .finally(() => {
      inFlightKeys.delete(key);
      setPending(key, false);
      const rerun = rerunByKey.get(key);
      rerunByKey.delete(key);
      if (rerun && useServerStore.getState().serverEpoch === serverEpoch) hydrateLiveMessageResolvedQuotes(rerun, { force: true });
    });
}

export function clearResolvedQuotesHydration(): void {
  useResolvedQuotesHydrationStore.getState().clearAll();
}

registerServerReset(() => {
  clearResolvedQuotesHydration();
});
