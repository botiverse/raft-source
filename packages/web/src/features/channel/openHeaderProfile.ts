import { trackConversationHeaderAction } from "../../analytics/entries";
import { useProfileStore } from "../../store/profileStore";
import type { HeadProfileAction } from "./useChannelHeadToggles";
import type { Channel } from "../../store/channelStore";

/**
 * The avatar in a DM's, an agent DM's or a Lounge's header opens that person's or agent's profile
 * (conversation_header_action_selected open_profile, surface title). Nothing without an id.
 */
export function openHeaderProfile(type: "agent" | "human", id: string | null | undefined, conversation: "channel" | "dm", compact: boolean): void {
  if (!id) return;
  trackConversationHeaderAction("open_profile", "title", conversation, compact);
  useProfileStore.getState().openProfile(type, id, { openSource: "channel" });
}

/** Resolves the header profile action for Human DM, Agent DM, and Agent Lounge object windows. */
export function resolveWindowHeadProfile({
  channel,
  onOpenProfile,
}: {
  channel: Channel | null;
  onOpenProfile?: (kind: "agent" | "human", id: string) => void;
}): HeadProfileAction | null {
  if (!channel || !onOpenProfile) return null;
  if (channel.type === "dm" && channel.peerId) {
    const kind = channel.peerType === "agent" ? "agent" : "human";
    return { kind, id: channel.peerId, conversation: "dm", onOpen: onOpenProfile };
  }
  if (channel.type !== "dm" && channel.type !== "thread" && channel.loungeAgentId) {
    return { kind: "agent", id: channel.loungeAgentId, conversation: "channel", onOpen: onOpenProfile };
  }
  return null;
}
