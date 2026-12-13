import { useCallback } from "react";
import { useIntl } from "react-intl";
import type { Channel } from "../../store/channelStore";
import { useAgentLoungeEnabled } from "../agent/agentLounge";
import { useChannelDisplayName } from "../agent/channelDisplayName";

/** A DM's name in a list: `@person`. */
export function dmChannelLabel(channel: Channel) {
  return `@${channel.peerDisplayName || channel.peerName || channel.name}`;
}

/** A DM with an agent, where that agent may also have a Lounge. */
export function isAgentDm(channel: Channel) {
  return channel.type === "dm" && channel.peerType === "agent" && !!channel.peerId;
}

/**
 * A destination's name in words, for a label, a "Send to …" line or a
 * screen reader: a Lounge by "{Name}'s Lounge" (its own name is a reserved
 * slug), and, while Lounges are on, a DM with an agent as "{Name} (private
 * chat)", since the agent's Lounge is a destination too
 * (design/patterns/lists.md#an-agents-two-conversations).
 */
export function useChannelDestinationLabel(): (channel: Channel) => string {
  const { formatMessage } = useIntl();
  const loungesOn = useAgentLoungeEnabled();
  const channelDisplayName = useChannelDisplayName();
  return useCallback((channel: Channel) => {
    if (loungesOn && isAgentDm(channel)) {
      return formatMessage({ id: "agent.lounge.privateChatTarget" }, { name: channel.peerDisplayName || channel.peerName || channel.name });
    }
    return channel.type === "dm" ? dmChannelLabel(channel) : channelDisplayName(channel).label;
  }, [channelDisplayName, formatMessage, loungesOn]);
}

/**
 * Which of an agent's two conversations a row is, for the hint at its end:
 * "lounge" for a Lounge, "private" for an agent's DM while Lounges are on,
 * null for anything else (design/patterns/lists.md#an-agents-two-conversations).
 */
export function channelSide(channel: Channel, loungesOn: boolean): "lounge" | "private" | null {
  if (channel.loungeAgentId) return "lounge";
  return loungesOn && isAgentDm(channel) ? "private" : null;
}
