import { useCallback, useMemo } from "react";

import { useChannelStore } from "../../store/channelStore";
import type { Task } from "../../store/taskStore";
import { formatTaskConversationRef } from "../../utils/taskConversation";
import { useLoungeRefName } from "../agent/agentLounge";

/**
 * The task's ref as the task conversation names it (`#channel:#7`,
 * `dm:@Martin:#7`, `lounge:@Agent:#7`): the dialog's bar, a task tab's label.
 * Live: a renamed channel or peer renames it. Null without a task.
 */
export function useTaskConversationRef(task: Pick<Task, "taskNumber" | "channelId" | "channelName" | "channelType"> | null): string | null {
  const dmPeerName = useChannelStore((s) => (task?.channelType === "dm"
    ? s.dmChannels.find((c) => c.id === task.channelId)?.peerName ?? null
    : null));
  const loungeAgentName = useLoungeRefName(task?.channelId ?? null);
  if (!task) return null;
  return formatTaskConversationRef({
    taskNumber: task.taskNumber,
    channelName: task.channelName,
    channelType: task.channelType,
    dmPeerName,
    loungeAgentName,
  });
}

/**
 * The DM peer's name for many tasks at once (a list's rows, the Tasks page):
 * the `@<name>` of a DM's `dm:@<name>:#7` ref, null for anything else or a DM
 * the reader's DM list does not hold. The server board lists only the
 * reader's own DMs, so their rows are the ones this reads.
 */
export function useDmPeerNameLookup(): (channelId: string | null | undefined) => string | null {
  const dmChannels = useChannelStore((s) => s.dmChannels);
  const peerNameById = useMemo(() => new Map(dmChannels.map((channel) => [channel.id, channel.peerName ?? null])), [dmChannels]);
  return useCallback((channelId: string | null | undefined) => (channelId ? peerNameById.get(channelId) ?? null : null), [peerNameById]);
}
