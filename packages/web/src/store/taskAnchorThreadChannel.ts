import api from "../api/client";
import { useServerStore } from "./serverStore";
import { isKnownSubConversationChannel } from "./subConversationGuard";
import type { KnownThreadChannelsSnapshot } from "./subConversationGuard";
import type { TaskModalAnchor } from "./threadStore";

/**
 * Resolves (creating on the first durable send) the conversation a task
 * surface is anchored on: the task's own conversation (task v2, keyed by
 * `taskId`) or a pre-v2 task's host-message thread (`parentMessageId`).
 * `readAnchor` is read again after the request, so an answer for an anchor
 * that has moved on is refused instead of landing on the new one. Resolution
 * alone stays local; the surface binds the channel on durable accept
 * (ThreadPanel's onChannelResolved). The task dialog's slot reads it through
 * `threadStore.ensureTaskModalThreadChannel`; any other task surface passes
 * its own anchor (features/thread/taskSurface.ts).
 */
export async function ensureTaskAnchorThreadChannel(
  readAnchor: () => TaskModalAnchor | null,
  knownThreads: () => KnownThreadChannelsSnapshot,
): Promise<string> {
  const slot = readAnchor();
  if (!slot) {
    throw new Error("No open task modal to resolve");
  }
  if (slot.threadChannelId) return slot.threadChannelId;
  if (slot.taskId && !slot.parentMessageId) {
    // Task v2: a task without its own conversation yet (a pre-v2 task) gets
    // it on the first durable send. The answer is this server's LOCAL
    // conversation; the panel binds the slot on durable accept.
    const taskId = slot.taskId;
    const taskServerSlug = slot.serverSlug;
    const taskServerEpoch = useServerStore.getState().serverEpoch;
    const { data } = await api.post(`/tasks/${taskId}/conversation`);
    const conversationChannelId = (data as { conversationChannelId?: unknown } | null)?.conversationChannelId;
    if (typeof conversationChannelId !== "string" || conversationChannelId.length === 0) {
      throw new Error("Task conversation creation did not return a channel id");
    }
    const currentTaskSlot = readAnchor();
    if (
      useServerStore.getState().serverEpoch !== taskServerEpoch
      || !currentTaskSlot
      || currentTaskSlot.taskId !== taskId
      || currentTaskSlot.serverSlug !== taskServerSlug
    ) {
      throw new Error("Task context changed while creating its conversation");
    }
    return conversationChannelId;
  }
  const { parentChannelId, parentMessageId, serverSlug } = slot;
  if (!parentChannelId || !parentMessageId) {
    throw new Error("No open task modal to resolve");
  }
  if (isKnownSubConversationChannel(parentChannelId, knownThreads())) {
    throw new Error("Cannot create a thread inside a thread or task conversation");
  }

  const serverEpoch = useServerStore.getState().serverEpoch;
  const { data } = await api.post(`/channels/${parentChannelId}/threads`, {
    parentMessageId,
  });
  if (typeof data?.threadChannelId !== "string" || data.threadChannelId.length === 0) {
    throw new Error("Thread creation did not return a channel id");
  }
  if (
    useServerStore.getState().serverEpoch !== serverEpoch
    || (serverSlug && useServerStore.getState().current?.slug !== serverSlug)
  ) {
    throw new Error("Thread context changed while creating the thread");
  }
  const current = readAnchor();
  if (
    !current
    || current.serverSlug !== serverSlug
    || current.parentChannelId !== parentChannelId
    || current.parentMessageId !== parentMessageId
  ) {
    throw new Error("Thread context changed while creating the thread");
  }
  // Same discipline as the side thread: resolution alone stays local; the
  // slot is bound on durable accept (ThreadPanel's onChannelResolved).
  return data.threadChannelId;
}
