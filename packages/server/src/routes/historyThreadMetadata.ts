import * as channelService from "../services/channelService";

type HistoryMessageThreadCandidate = {
  id: string;
  threadId?: string | null;
};

type HistoryThreadSummary = {
  threadChannelId: string;
  replyCount: number;
};

export function getHistoryThreadParentMessageIds<T extends HistoryMessageThreadCandidate>(messages: T[]): string[] {
  return [...new Set(
    messages
      .filter((message) => typeof message.threadId === "string" && message.threadId.length > 0)
      .map((message) => message.id),
  )];
}

export function applyHistoryThreadMetadata<
  T extends HistoryMessageThreadCandidate,
>(
  messages: T[],
  threadSummaries: Record<string, HistoryThreadSummary>,
): Array<T & { replyCount: number }> {
  return messages.map((message) => ({
    ...message,
    replyCount: threadSummaries[message.id]?.replyCount ?? 0,
  }));
}

/** The page's messages with `replyCount` (0 without a thread); queries only when a page row has a thread. */
export async function withThreadReplyCounts<T extends HistoryMessageThreadCandidate>(messages: T[]): Promise<Array<T & { replyCount: number }>> {
  const parentIds = getHistoryThreadParentMessageIds(messages);
  const summaries = parentIds.length > 0 ? await channelService.getThreadSummariesForParentMessages(parentIds) : {};
  return applyHistoryThreadMetadata(messages, summaries);
}
