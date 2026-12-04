import api from "../api/client";
import { useServerStore } from "./serverStore";
import { buildThreadLookupError, isKnownSubConversationChannel, isThreadAbsentLookupError } from "./subConversationGuard";
import type { ThreadSummary } from "./threadStore";

export type ThreadLookupError = {
  parentChannelId: string;
  parentMessageId: string;
  unavailable?: boolean;
  unresolved?: boolean;
};

/**
 * Resolves the durable thread channel for `(parentChannelId, parentMessageId)`
 * without mutating the main side-thread's `openParent*` / `openThread*` slot.
 */
export async function resolveThreadChannelForParentFromStore(params: {
  parentChannelId: string;
  parentMessageId: string;
  getCachedThreadChannelId: () => string | null;
  recordSummary: (summary: ThreadSummary) => void;
}): Promise<{ threadChannelId: string | null; error: ThreadLookupError | null }> {
  const cachedId = params.getCachedThreadChannelId();
  if (cachedId) return { threadChannelId: cachedId, error: null };
  const serverEpoch = useServerStore.getState().serverEpoch;
  try {
    const { data } = await api.get(`/channels/${params.parentChannelId}/threads/${params.parentMessageId}`);
    if (useServerStore.getState().serverEpoch !== serverEpoch) {
      return { threadChannelId: null, error: null };
    }
    if (data?.threadChannelId) {
      params.recordSummary({
        threadChannelId: data.threadChannelId,
        replyCount: data.replyCount ?? 0,
        lastReplyAt: data.lastReplyAt ?? null,
        participantIds: data.participantIds ?? [],
        unreadCount: data.unreadCount ?? 0,
        firstUnreadMessageId: data.firstUnreadMessageId ?? null,
      });
      return { threadChannelId: data.threadChannelId, error: null };
    }
    return { threadChannelId: null, error: null };
  } catch (err: unknown) {
    if (isThreadAbsentLookupError(err)) return { threadChannelId: null, error: null };
    if (useServerStore.getState().serverEpoch !== serverEpoch) {
      return { threadChannelId: null, error: null };
    }
    return {
      threadChannelId: null,
      error: buildThreadLookupError(params.parentChannelId, params.parentMessageId, err),
    };
  }
}

/**
 * Ensures (creates on first durable send) the thread channel for
 * `(parentChannelId, parentMessageId)` without touching `openThread*` or `taskModal`.
 */
export async function ensureThreadChannelForParentFromStore(params: {
  parentChannelId: string;
  parentMessageId: string;
  getCachedThreadChannelId: () => string | null;
  knownSubConversationSnapshot: Parameters<typeof isKnownSubConversationChannel>[1];
  recordSummary: (summary: ThreadSummary) => void;
}): Promise<string> {
  const cachedId = params.getCachedThreadChannelId();
  if (cachedId) return cachedId;
  if (isKnownSubConversationChannel(params.parentChannelId, params.knownSubConversationSnapshot)) {
    throw new Error("Cannot create a thread inside a thread or task conversation");
  }
  const serverEpoch = useServerStore.getState().serverEpoch;
  const { data } = await api.post(`/channels/${params.parentChannelId}/threads`, {
    parentMessageId: params.parentMessageId,
  });
  if (typeof data?.threadChannelId !== "string" || data.threadChannelId.length === 0) {
    throw new Error("Thread creation did not return a channel id");
  }
  if (useServerStore.getState().serverEpoch !== serverEpoch) {
    throw new Error("Thread context changed while creating the thread");
  }
  params.recordSummary({
    threadChannelId: data.threadChannelId,
    replyCount: data.replyCount ?? 0,
    lastReplyAt: data.lastReplyAt ?? null,
    participantIds: data.participantIds ?? [],
    unreadCount: data.unreadCount ?? 0,
    firstUnreadMessageId: data.firstUnreadMessageId ?? null,
  });
  return data.threadChannelId;
}

export function isServedThreadRowRead(
  thread: { threadChannelId: string; latestActivitySeq: string | null; readStateVersion?: number | null },
  local: { unreadCount: number; latestActivitySeq: string | null } | undefined,
  ledger: { readStateVersion: number; maxReadSeq: number | string } | null | undefined,
): boolean {
  const latestSeq = thread.latestActivitySeq;
  if (latestSeq == null) return false;
  if (local && local.unreadCount === 0 && local.latestActivitySeq === latestSeq) return true;
  if (!ledger || ledger.readStateVersion <= (thread.readStateVersion ?? 0)) return false;
  return BigInt(ledger.maxReadSeq) >= BigInt(latestSeq);
}
