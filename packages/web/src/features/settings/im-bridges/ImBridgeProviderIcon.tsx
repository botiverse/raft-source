import { MessagesSquare } from "lucide-react";
import { IconTile } from "@botiverse/raft-ui";
import type { ImBridgeProviderId } from "@botiverse/raft-shared";
import { ChannelKindIcon } from "../../../components/channel/channelKindIcon";

const GLYPH_SIZE = { xs: 12, sm: 14, md: 18 } as const;

/**
 * A provider's tile, with the glyph its channels carry in the sidebar: Slack's mark, the chat app's glyph for Feishu
 * (no public Feishu vector), and the same chat-app glyph for a provider without a mark of its own (v3 §3; its name is
 * always beside it, so it can't be mistaken). Decorative: the tile is hidden from assistive tech, the name says it.
 */
export function ImBridgeProviderIcon({ provider, size = "sm" }: { provider: ImBridgeProviderId | string; size?: "xs" | "sm" | "md" }) {
  const known = provider === "slack" || provider === "feishu";
  return (
    <IconTile size={size} data-provider={provider}>
      {known
        ? <ChannelKindIcon type="channel" slack={provider === "slack"} feishu={provider === "feishu"} size={GLYPH_SIZE[size]} />
        : <MessagesSquare />}
    </IconTile>
  );
}
