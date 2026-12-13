import { useMemo } from "react";
import { SidebarRoot, SidebarSectionCount, SidebarSectionTitle } from "@botiverse/raft-ui";
import fixtureData from "../../visual-testing/shared/fixtureData.json";
import { ChannelRow } from "../src/features/sidebar/rows/ChannelRow";
import { SIDEBAR_SECTION_ROWS_CLASS } from "../src/features/sidebar/rows/sidebarRowClasses";
import { SidebarSectionHeader } from "../src/features/sidebar/sections/SidebarSectionHeader";
import { SidebarSectionToggle } from "../src/features/sidebar/sections/SidebarSectionToggle";
import { SidebarSectionChevronIcon } from "../src/features/sidebar/sections/SidebarSectionChevronIcon";
import type { SidebarLongPress } from "../src/features/sidebar/sidebarContextMenu";
import type { Channel } from "../src/store/channelStore";
import { useMessageStore } from "../src/store/messageStore";

// Channels connected to a chat app in the sidebar's External section (raft-design channel.md; Feishu
// bridge F6c, task #botiverse-raft-IM-bridge:#74): Slack's mark and the chat-app glyph Feishu uses (no
// public Feishu vector), each public and private, and the same warning Badge as the channel header
// while sync is paused, waiting or blocked, whichever app. The real ChannelRow; React only.

export const BRIDGED_CHANNEL_ROWS_CASE_IDS = [
  "components.sidebar.bridged-channel-rows",
  "components.sidebar.bridged-channel-rows.dark",
  "components.sidebar.bridged-channel-rows.narrow",
] as const;
type CaseId = (typeof BRIDGED_CHANNEL_ROWS_CASE_IDS)[number];

const createdAt = fixtureData.times.entityCreatedAtIso;
const serverId = fixtureData.server.id;
const since = createdAt;
const row = (id: string, name: string, type: "channel" | "private", bridge: Channel["bridge"]): Channel =>
  ({ id, serverId, name, description: null, type, createdAt, joined: true, bridge } as Channel);
const ROWS: Channel[] = [
  row("ch-slack-sync", "slack-launch", "channel", { provider: "slack", providerConversationId: "C1", state: "active" }),
  row("ch-slack-paused", "slack-support", "private", { provider: "slack", providerConversationId: "C2", state: "paused", stateReason: "provider_channel_archived" }),
  row("ch-feishu-sync", "feishu-design", "channel", { provider: "feishu", providerConversationId: "oc_1", state: "active" }),
  row("ch-feishu-private", "feishu-finance", "private", { provider: "feishu", providerConversationId: "oc_2", state: "active" }),
  row("ch-feishu-paused", "feishu-partners-long-channel-name", "channel", { provider: "feishu", providerConversationId: "oc_3", state: "paused", stateReason: "provider_bot_removed" }),
  row("ch-feishu-waiting", "feishu-ops", "private", { provider: "feishu", providerConversationId: "oc_4", state: "active", outbound: { status: "waiting", reason: "connection", since } }),
  row("ch-feishu-pending", "feishu-new", "channel", { provider: "feishu", providerConversationId: "oc_5", state: "paused", stateReason: "provisioning_preflight_pending" }),
];

const ignore = () => {};
const noLongPress = (): SidebarLongPress => ({}) as SidebarLongPress;

export function BridgedChannelRowsCase({ caseId }: { caseId: CaseId }) {
  useMemo(() => useMessageStore.setState({ unreadCounts: { "ch-feishu-sync": 2 } } as never), []);
  const narrow = caseId.endsWith(".narrow");
  return (
    <div data-visual-case={caseId} className="bg-layer-canvas p-4">
      <div data-shot="scene" className={narrow ? "w-[200px]" : "w-[260px]"}>
        <SidebarRoot className="@container/sidebar relative flex w-full flex-col border-r border-line-seam bg-layer-sidebar font-sans text-foreground select-none">
          <SidebarSectionHeader sectionKey="system:joint" open onToggleSection={ignore}>
            <SidebarSectionToggle sectionKey="system:joint" onToggleSection={ignore} aria-expanded>
              <SidebarSectionChevronIcon open />
              <SidebarSectionTitle>External</SidebarSectionTitle>
              <SidebarSectionCount>{ROWS.length}</SidebarSectionCount>
            </SidebarSectionToggle>
          </SidebarSectionHeader>
          <div className={SIDEBAR_SECTION_ROWS_CLASS}>
            {ROWS.map((channel) => (
              <div key={channel.id} className="relative">
                <ChannelRow channel={channel} selected={false} menuOpen={false} onSelect={ignore} onContextMenu={ignore} makeLongPress={noLongPress} />
              </div>
            ))}
          </div>
        </SidebarRoot>
      </div>
    </div>
  );
}
