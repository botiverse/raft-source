import { buildMessagePermalink } from "../../hooks/useAppNavigate";
import { useChannelStore } from "../../store/channelStore";
import { useServerStore } from "../../store/serverStore";
import { useThreadStore } from "../../store/threadStore";

/** This message on the web, for "Open in web": its permalink, in its thread when it is a reply there. */
export function useMessageWebHref(messageId: string, channelId: string): string | null {
  const serverSlug = useServerStore((state) => state.current?.slug);
  const inOpenThread = useThreadStore((state) => state.openThreadChannelId === channelId);
  const parentChannelId = useThreadStore((state) => state.openParentChannelId);
  const parentMessageId = useThreadStore((state) => state.openParentMessageId);
  const linkChannelId = inOpenThread && parentChannelId ? parentChannelId : channelId;
  const isDm = useChannelStore((state) => state.dmChannels.some((channel) => channel.id === linkChannelId));
  if (!serverSlug) return null;
  return buildMessagePermalink(serverSlug, linkChannelId, messageId, {
    routeKind: isDm ? "dm" : "channel",
    threadParentMessageId: inOpenThread ? parentMessageId : null,
  });
}
