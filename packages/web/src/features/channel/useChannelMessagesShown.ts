import { useCallback } from "react";
import { useLocalMessageDeletesApplied } from "../../components/message/localMessageDeletes";
import { selectChannelMessageBucket, useMessageStore } from "../../store/messageStore";
import type { Message } from "../../store/messageStore";
import { useThreadStore } from "../../store/threadStore";

/**
 * A conversation's messages as its timeline shows them (#proj-chat:#65):
 * deletes this device confirmed and hasn't sent (Undo still open) read as
 * deleted; messages hidden for me leave the list, but a thread root with
 * replies keeps its "only for you" line (the server's placeholder once it
 * answers: Message.hiddenForMe).
 */
export function useChannelMessagesShown(channelId: string | null): Message[] {
  const stored = useMessageStore((s) => selectChannelMessageBucket(s, channelId));
  const summaries = useThreadStore((s) => s.summaries);
  const keepHiddenThreadRoot = useCallback((message: Message) => (summaries[message.id]?.replyCount ?? 0) > 0, [summaries]);
  return useLocalMessageDeletesApplied(stored, keepHiddenThreadRoot);
}
