import type { IntlShape } from "react-intl";
import type { ConversationInboxItem } from "../../store/inboxStore";
import { channelDisplayName } from "../agent/channelDisplayName";

export type ChannelLike = {
  id: string;
  name: string;
  type?: string | null;
  archivedAt?: string | null;
  peerDisplayName?: string | null;
  peerName?: string | null;
};

export function itemFilterChannelLabel(
  item: ConversationInboxItem,
  channels: ChannelLike[],
  dmChannels: ChannelLike[],
  formatMessage: IntlShape["formatMessage"],
): string {
  if (item.kind === "thread") {
    if (item.parentChannelType === "dm") {
      const ch = channels.find((c) => c.id === item.parentChannelId)
        || dmChannels.find((c) => c.id === item.parentChannelId);
      return `@${ch?.peerDisplayName || ch?.peerName || item.parentChannelName}`;
    }
    return channelDisplayName({ id: item.parentChannelId, name: item.parentChannelName, loungeAgent: item.loungeAgent }, { formatMessage }).label;
  }
  if (item.kind === "mention_action") {
    if (item.channelType === "dm") return `@${item.channelName}`;
    return channelDisplayName({ id: item.channelId, name: item.channelName }, { formatMessage }).label;
  }
  if (item.kind === "dm") {
    const ch = dmChannels.find((c) => c.id === item.channelId);
    return `@${ch?.peerDisplayName || ch?.peerName || item.channelName}`;
  }
  return channelDisplayName({ id: item.channelId, name: item.channelName, loungeAgent: item.loungeAgent }, { formatMessage }).label;
}
