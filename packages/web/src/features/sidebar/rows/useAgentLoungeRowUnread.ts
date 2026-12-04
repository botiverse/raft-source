import { useAgentLoungeUnread } from "../../../components/agent/agentLounge";
import { useScopeMarkedUnread } from "../../../store/markedUnreadStore";
import type { SidebarAgentLounge } from "../sidebarDisplayItems";

/**
 * Agent Lounge v0, default entry: what an agent's row (DmRow, AgentDmRow)
 * adds for the agent's Lounge when the row stands for both
 * (SidebarAgentLounge): the Lounge's unread and whether you were mentioned
 * there, as the Lounge's own row reads them (useAgentLoungeUnread: the
 * threads you follow there, live), and whether it is marked unread. A Lounge
 * muted before adds no count (its @ still shows). Nothing without `lounge`
 * or while the sidebar knows no Lounge for the agent yet.
 */
export function useAgentLoungeRowUnread(lounge: SidebarAgentLounge | null | undefined) {
  const entry = lounge?.entry;
  const { unread, mentioned } = useAgentLoungeUnread(entry);
  const markedUnread = useScopeMarkedUnread(entry?.channelId);
  if (!entry) return { unread: 0, mentioned: false, markedUnread: false };
  return { unread: entry.channel?.activityMuted === true ? 0 : unread, mentioned, markedUnread };
}
