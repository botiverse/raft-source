import { useShallow } from "zustand/react/shallow";
import { loungeListedByServer, useAgentLoungeUnread } from "../../components/agent/agentLounge";
import { useChannelStore } from "../../store/channelStore";
import { useMessageStore } from "../../store/messageStore";
import { findAgentLoungeSummary } from "../../store/storedChannel";
import type { AgentConversationSide } from "./AgentConversationHeading";

/**
 * Agent Lounge v0: the unread of the agent's conversation that is not open, for the head's avatar and its menu
 * (AgentConversationMenu). The sidebar's agent row counts both (#15990) and opens the Lounge, so what is left on
 * the row after that click must show where it is (Jasper, #proj-chat:#26).
 * - In the Lounge: your DM with the agent, its live count.
 * - In the DM: the agent's Lounge, as the sidebar row counts it (useAgentLoungeUnread: the threads you follow there,
 *   live; from an older server the Lounge channel's own count); a Lounge muted before counts nothing.
 */
export function useAgentOtherSideUnread(agentId: string, side: AgentConversationSide): number {
  const otherId = useChannelStore((s) => {
    if (side === "lounge") return s.dmChannels.find((dm) => dm.peerType === "agent" && dm.peerId === agentId)?.id ?? null;
    return s.loungeChannels.find((lounge) => lounge.loungeAgentId === agentId)?.id
      ?? findAgentLoungeSummary(s, agentId)?.channelId
      ?? null;
  });
  // In the DM: what the Lounge's unread is worked out from (LoungeUnreadSource), as the sidebar's entry has it.
  const lounge = useChannelStore(useShallow((s) => {
    if (side === "lounge" || !otherId) return null;
    const summary = findAgentLoungeSummary(s, agentId);
    const slice = s.loungeChannels.find((row) => row.id === otherId);
    return {
      channelId: otherId,
      summaryUnread: summary?.channelId === otherId ? summary.unreadCount ?? 0 : 0,
      summaryMentioned: false,
      listedByServer: loungeListedByServer(summary, slice),
      member: slice?.joined === true || summary?.joined === true,
      muted: slice?.activityMuted === true,
    };
  }));
  const loungeUnread = useAgentLoungeUnread(lounge).unread;
  const dmUnread = useMessageStore((s) => (side === "lounge" && otherId ? s.unreadCounts[otherId] ?? 0 : 0));
  if (side === "lounge") return dmUnread;
  return lounge && !lounge.muted ? loungeUnread : 0;
}
