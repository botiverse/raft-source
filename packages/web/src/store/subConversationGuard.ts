import { isSubConversationType } from "@botiverse/raft-shared";
import { useChannelStore } from "./channelStore";
import { isShownTaskConversation } from "./shownTaskConversations";
import { findStoredChannel } from "./storedChannel";

export interface KnownThreadChannelsSnapshot {
  openThreadChannelId?: string | null;
  taskModal?: { threadChannelId?: string | null } | null;
  followedThreads?: ReadonlyArray<{ threadChannelId: string }>;
  summaries?: Record<string, { threadChannelId: string } | undefined>;
}

/**
 * True when `channelId` is already known locally to be a sub-conversation
 * (`thread` or `task` conversation) rather than a top-level channel or DM.
 *
 * Threads never nest (#wg-rbac:#105, dm:@Warden:#1): callers and threadStore
 * use this guard to refuse opening or creating a thread under a thread or task
 * conversation.
 */
export function isKnownSubConversationChannel(
  channelId: string | null | undefined,
  threadSnapshot?: KnownThreadChannelsSnapshot | null,
): boolean {
  if (!channelId) return false;
  const stored = findStoredChannel(useChannelStore.getState(), channelId);
  if (isSubConversationType(stored?.type)) return true;
  if (!threadSnapshot) return false;
  if (threadSnapshot.openThreadChannelId === channelId) return true;
  if (threadSnapshot.taskModal?.threadChannelId === channelId) return true;
  // A task tab's conversation (shownTaskConversations), as the dialog slot's.
  if (isShownTaskConversation(channelId)) return true;
  if (threadSnapshot.followedThreads?.some((thread) => thread.threadChannelId === channelId)) return true;
  if (threadSnapshot.summaries) {
    for (const summary of Object.values(threadSnapshot.summaries)) {
      if (summary?.threadChannelId === channelId) return true;
    }
  }
  return false;
}

const THREAD_ABSENT_LOOKUP_CODE = "THREAD_NOT_FOUND";
const THREAD_ABSENT_LOOKUP_ERROR = "No thread found for this message";

/**
 * `GET /channels/:id/threads/:messageId` 404s both when the message genuinely
 * has no thread yet (normal "no replies yet" state) and when the lookup itself
 * failed (channel not visible, server mismatch). Only the former is empty.
 */
export function isThreadAbsentLookupError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("response" in err)) return false;
  const response = (err as { response?: { status?: unknown; data?: unknown } }).response;
  if (response?.status !== 404) return false;
  const data = response.data;
  if (typeof data !== "object" || data === null) return false;
  const body = data as { code?: unknown; error?: unknown };
  if (body.code !== undefined) return body.code === THREAD_ABSENT_LOOKUP_CODE;
  // refusal-ok: an old Server's 404 (before it sent THREAD_NOT_FOUND) has only the sentence; any 404 with a code is read by the code above.
  return body.error === THREAD_ABSENT_LOOKUP_ERROR;
}

/**
 * The lookup's answer that this server can't show the thread to this reader (403).
 */
export function isThreadUnavailableLookupError(err: unknown): boolean {
  return (err as { response?: { status?: unknown } } | null)?.response?.status === 403;
}

/** True when the server refused a nested-thread request (`400 nested_thread_unsupported`). */
export function isNestedThreadUnsupportedError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("response" in err)) return false;
  const response = (err as { response?: { status?: unknown; data?: unknown } }).response;
  if (response?.status !== 400) return false;
  const data = response.data;
  return typeof data === "object" && data !== null && (data as { code?: unknown }).code === "nested_thread_unsupported";
}

/** Build the stored `openThreadError` / `taskModal.error` object for a failed thread lookup. */
export function buildThreadLookupError(
  parentChannelId: string,
  parentMessageId: string,
  err: unknown,
): { parentChannelId: string; parentMessageId: string; unavailable: boolean; unresolved?: boolean } {
  const nestedRefused = isNestedThreadUnsupportedError(err);
  return {
    parentChannelId,
    parentMessageId,
    unavailable: nestedRefused || isThreadUnavailableLookupError(err),
    ...(nestedRefused ? { unresolved: true } : {}),
  };
}
