import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import api from "../../src/api/client";
import { ChannelDetailsSurface } from "../../src/components/channel/ChannelDetailsSurface";
import { EditChannelDialog } from "../../src/features/channel/EditChannelDialog";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { useAuthStore } from "../../src/store/authStore";
import type { Channel } from "../../src/store/channelStore";
import { useChannelStore } from "../../src/store/channelStore";
import { writeChannelAuthorityAnswers } from "../../src/store/channelAuthorityStore";
import { nextPatchSeq } from "../../src/store/channelDomain";
import type { Server } from "../../src/store/serverStore";
import { useServerStore } from "../../src/store/serverStore";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// The channel details column (ChannelDetailsSurface + EditChannelDialog) on
// fake data, no server, for screenshots of how a member connects their own
// server (#wg-rbac:#36). ?case=host-only|connected&mode=light|dark.
// host-only: a private channel on Raft, the viewer owning Kirby Lab, not
// connected. connected: the same channel shared with Peer (joint, Raft hosts).
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";
const caseId = params.get("case") === "connected" ? "connected" : "host-only";

// No backend: every read answers empty, every write is refused.
api.get = (async () => ({ data: {} })) as typeof api.get;
api.post = (async () => { throw new Error("visual fixture"); }) as typeof api.post;
api.patch = (async () => { throw new Error("visual fixture"); }) as typeof api.patch;

const createdAt = "2026-11-01T00:00:00.000Z";
const server = (id: string, name: string, slug: string): Server => ({
  id, name, slug, avatarUrl: null, ownerId: "user-kirby", onboardingAgentId: null, hideHumansFromMembers: false,
  plan: "pro", planDowngradedAt: null, role: "owner", createdAt,
});
const RAFT = server("server-raft", "Raft", "raft");
const KIRBY_LAB = server("server-kirby-lab", "Kirby Lab", "kirby-lab");

const base: Channel = {
  id: "channel-launch", serverId: RAFT.id, name: "launch", description: "Launch plans, shared with the people who ship it",
  type: "private", createdAt, joined: true, archivedAt: null, hasExternalRelation: false, jointServers: [],
};
const baseCapabilities = { editChannelMetadata: true, changeChannelVisibility: true, archiveChannels: true, deleteChannels: true };
const channel: Channel = caseId === "connected"
  ? {
      ...base,
      type: "joint",
      jointRole: "host",
      jointServers: [
        { serverId: RAFT.id, serverName: RAFT.name, serverSlug: RAFT.slug, role: "host", status: "active", isCurrentServer: true },
        { serverId: "server-peer", serverName: "Peer", serverSlug: "peer", role: "participant", status: "active" },
      ],
    }
  : base;

useAuthStore.setState({ user: { id: "user-kirby", name: "kirby" }, initialized: true } as never);
useServerStore.setState({ current: RAFT, servers: [RAFT, KIRBY_LAB], members: [], loading: false } as never);
useChannelStore.setState({ channels: [channel], dmChannels: [] } as never);
// The viewer's authority, as the per-viewer read would answer it.
writeChannelAuthorityAnswers([{
  id: channel.id,
  channelCapabilities: caseId === "connected" ? { ...baseCapabilities, federateChannels: true } : baseCapabilities,
}], nextPatchSeq());

const noop = () => {};

const render = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VisualTestingRoot mode={mode}>
      <main className="min-h-screen bg-layer-canvas text-foreground" data-shot="scene">
        <ChannelDetailsSurface open onClose={noop}>
          <EditChannelDialog
            channelId={channel.id}
            initialName={channel.name}
            initialDescription={channel.description ?? ""}
            onLeaveChannel={noop}
            onClose={noop}
          />
        </ChannelDetailsSurface>
      </main>
    </VisualTestingRoot>
  </StrictMode>,
);
const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(render);
else render();
