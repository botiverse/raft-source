import { useMessageStore } from "../../store/messageStore";
import { applyLocalMessagePatch, refreshQuotesNaming } from "../../store/messageUpdatedApply";
import { markHiddenForMe } from "./localMessageDeletes";

// Delete for me (#proj-chat:#65, server slock#18123), as it lands on this
// device: the server's answer and event, and what they change here. Kept
// apart from the request (messageMutationClient.ts) so the socket bridge can
// take `message:hidden` without loading the API client's auth (it loads in
// node: tests/socketBridgeNodeLoad.test.ts).

// Declared here, by its one producer, not in messageStore.ts (at its size cap).
declare module "../../store/messageStore" {
  interface Message {
    /**
     * The server's placeholder for a thread root this person hid that keeps
     * its replies: only id, channelId, seq, createdAt and threadId come with
     * it, content "". Drawn as one muted line (MessageItem); lists never drop it.
     */
    hiddenForMe?: boolean;
  }
}

export interface HiddenForMe {
  messageId: string;
  channelId: string;
  /** A thread root that keeps its replies: it stays as the server's placeholder. */
  hiddenForMe?: true;
}

/** The server's `{ messageId, channelId, hidden: true }` (the PUT's answer and `message:hidden`), else null. */
export function readHiddenForMe(payload: unknown): HiddenForMe | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { messageId, channelId, hidden } = payload as Record<string, unknown>;
  if (hidden !== true || typeof messageId !== "string" || !messageId || typeof channelId !== "string" || !channelId) return null;
  return (payload as Record<string, unknown>).hiddenForMe === true ? { messageId, channelId, hiddenForMe: true } : { messageId, channelId };
}

/**
 * This person hid a message, here or on another device (the PUT's answer,
 * `message:hidden`, or a `message` delete in /api/sync/changes after being
 * away): it leaves the lists on this device, and the replies quoting it ask
 * again (their quote reads `hidden`, drawn as deleted). A thread root that
 * keeps its replies (`hiddenForMe`) stays as the server's placeholder: one
 * muted line, no words. `channelId` unknown (a sync change carries only the
 * id): the conversation that holds it.
 */
export function applyMessageHiddenForMe({ messageId, channelId, hiddenForMe }: Partial<HiddenForMe> & { messageId: string }): void {
  markHiddenForMe(messageId);
  const conversation = channelId || channelHolding(messageId);
  if (!conversation) return;
  if (hiddenForMe) {
    applyLocalMessagePatch({ id: messageId, channelId: conversation, hiddenForMe: true, content: "" }, { source: "other", expectHit: false });
  }
  refreshQuotesNaming(messageId, conversation);
}

function channelHolding(messageId: string): string | null {
  for (const [channelId, rows] of Object.entries(useMessageStore.getState().channelMessages)) {
    if (rows?.some((row) => row.id === messageId)) return channelId;
  }
  return null;
}
