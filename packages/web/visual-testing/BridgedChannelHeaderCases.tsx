import { useMemo } from "react";
import fixtureData from "../../visual-testing/shared/fixtureData.json";
import PanelHeader from "../src/components/ui/PanelHeader";
import { ChannelIcon } from "../src/components/channel/channelKindIcon";
import { ChannelBridgeSyncBadge } from "../src/features/channel/ChannelBridgeSyncBadge";
import type { Channel } from "../src/store/channelStore";
import { useServerStore } from "../src/store/serverStore";

// The channel header of a channel connected to Feishu whose sync stopped (Feishu bridge F6c, task
// #botiverse-raft-IM-bridge:#74): PanelHeader with the location tile, the name and the warning Badge
// as ChatPanel composes them, and a Slack one for comparison. The `.tooltip-*` cases open the Badge's tooltip:
// an owner's tooltip points at Settings, a member's says to ask an owner or admin. React only.

export const BRIDGED_CHANNEL_HEADER_CASE_IDS = [
  "components.channel.bridged-header",
  "components.channel.bridged-header.dark",
  "components.channel.bridged-header.tooltip-admin",
  "components.channel.bridged-header.tooltip-member",
] as const;
type CaseId = (typeof BRIDGED_CHANNEL_HEADER_CASE_IDS)[number];

const createdAt = fixtureData.times.entityCreatedAtIso;
const serverId = fixtureData.server.id;
const FEISHU: Channel = {
  id: "ch-feishu-partners", serverId, name: "partners", description: "Shared with the partners' Feishu group", type: "private", createdAt, joined: true,
  bridge: { provider: "feishu", providerConversationId: "oc_partners", state: "paused", stateReason: "provider_bot_removed" },
} as Channel;
const SLACK: Channel = {
  id: "ch-slack-support", serverId, name: "support", description: "Synced with #support in Slack", type: "channel", createdAt, joined: true,
  bridge: { provider: "slack", providerConversationId: "C1", state: "paused", stateReason: "provider_channel_archived" },
} as Channel;

function Header({ channel, tooltipOpen = false }: { channel: Channel; tooltipOpen?: boolean }) {
  return (
    <PanelHeader
      icon={<ChannelIcon channel={channel} />}
      iconTone="location"
      iconAlwaysVisible
      title={channel.name}
      titleSuffix={<div className="flex items-center gap-1.5"><ChannelBridgeSyncBadge channel={channel} tooltipDefaultOpen={tooltipOpen} /></div>}
      subtitle={channel.description}
      subtitleMultiline
    />
  );
}

export function BridgedChannelHeaderCase({ caseId }: { caseId: CaseId }) {
  const role = caseId.endsWith("tooltip-member") ? "member" : "owner";
  useMemo(() => useServerStore.setState({ current: { id: serverId, slug: fixtureData.server.slug, name: fixtureData.server.name, role } } as never), [role]);
  const tooltipCase = caseId.includes(".tooltip-");
  return (
    <div data-visual-case={caseId} className="bg-layer-canvas p-4">
      <div data-shot="scene" className={`w-[560px] stack-y-3 ${tooltipCase ? "pb-28" : ""}`}>
        <div className="rounded-control border border-line-seam bg-layer-panel"><Header channel={FEISHU} tooltipOpen={tooltipCase} /></div>
        {!tooltipCase && <div className="rounded-control border border-line-seam bg-layer-panel"><Header channel={SLACK} /></div>}
      </div>
    </div>
  );
}
