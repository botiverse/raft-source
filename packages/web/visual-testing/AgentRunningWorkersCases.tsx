import { useMemo } from "react";
import type { ReactNode } from "react";
import { AgentActivityInfo } from "../src/components/agent/channelMemberParts";
import { ChannelMemberRow } from "../src/components/channel/ChannelMemberList";
import { AvatarOriginCorner } from "../src/components/member/MemberLabelParts";
import { AgentStatusBadge } from "../src/features/agent/AgentStatusBadge";
import { PanelTitle } from "@botiverse/raft-ui";
import { ActivityMutedBadge } from "../src/features/channel/ActivityMutedBadge";
import { AgentConversationHeading } from "../src/features/channel/AgentConversationHeading";
import { AgentDMStatus } from "../src/features/channel/AgentDMStatus";
import { MemberRowName } from "../src/features/channel/MemberRowName";
import { MembersAgentGroup } from "../src/features/members/MembersAgentList";
import type { MemberEntry } from "../src/features/members/membersPageModel";
import type { Agent } from "../src/store/agentStore";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import type { Machine } from "../src/store/machineStore";
import { useMachineStore } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import { memberOrigin } from "../src/utils/memberOrigin";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// An agent whose Worker is working shows as busy (docs/contracts/worker-snapshot.md
// "Presence"), on the four surfaces that show an agent's presence: the Members
// page row, the profile's status chip, an agent DM's head and a joint
// channel's member row. Each puts the agent working through its Workers (Kirby,
// 2 Workers: busy light, "Working through 2 Workers") next to a plain online
// one (Sage: online light, "Online"). The joint row is another server's agent
// (Otto, of Acme): the server sends 1 for some, never the count, and it reads
// "Working through Workers". The real components over the agent store primed
// as the server's pushes leave it (`runningWorkers`). React only, no parity gate.

export const AGENT_RUNNING_WORKERS_CASE_IDS = [
  "components.agent-presence.running-workers.members-row",
  "components.agent-presence.running-workers.members-row.dark",
  "components.agent-presence.running-workers.profile-chip",
  "components.agent-presence.running-workers.profile-chip.dark",
  "components.agent-presence.running-workers.dm-header",
  "components.agent-presence.running-workers.dm-header.dark",
  "components.agent-presence.running-workers.joint-member-row",
  "components.agent-presence.running-workers.joint-member-row.dark",
] as const;
export type AgentRunningWorkersCaseId = (typeof AGENT_RUNNING_WORKERS_CASE_IDS)[number];

export function isAgentRunningWorkersCase(caseId: string): caseId is AgentRunningWorkersCaseId {
  return (AGENT_RUNNING_WORKERS_CASE_IDS as readonly string[]).includes(caseId);
}

type Surface = "members-row" | "profile-chip" | "dm-header" | "joint-member-row";

function surfaceOf(caseId: AgentRunningWorkersCaseId): Surface {
  return caseId.replace("components.agent-presence.running-workers.", "").replace(/\.dark$/, "") as Surface;
}

const SERVER_ID = fixtureData.server.id;
const PEER_SERVER = { serverId: "visual-rw-acme", serverName: "Acme", serverSlug: "acme", serverAvatarUrl: null };
const OWNER = fixtureData.humans.owner;

const MACHINE = {
  id: "visual-rw-mac",
  name: "studio-mac",
  status: "online",
  runtimes: ["claude", "codex"],
  isComputer: true,
  computerAttachedByCurrentUser: true,
  controlledByCurrentUser: true,
  userId: OWNER.id,
} as unknown as Machine;

function agent(id: string, name: string, displayName: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    serverId: SERVER_ID,
    name,
    displayName,
    avatarUrl: "pixel:robot",
    description: null,
    status: "active",
    runtime: "claude",
    model: "claude-opus-4-7",
    executionMode: "byoc",
    blockedReason: null,
    machineId: MACHINE.id,
    deletedAt: null,
    ...over,
  } as unknown as Agent;
}

/** Working through 2 Workers. */
const BUSY = agent("visual-rw-kirby", "kirby", "Kirby");
/** Online, no Workers. */
const FREE = agent("visual-rw-sage", "sage", "Sage", { runtime: "codex", model: "gpt-5.5" });
/** Another server's agent in a joint channel: not in this server's agent list; its roster row brings its server. */
const PEER = agent("visual-rw-otto", "otto", "Otto", { serverId: PEER_SERVER.serverId, machineId: null });

/** The agent's activity as the server's push leaves it: online, with `runningWorkers` when some are working. */
function pushOnline(agentId: string, runningWorkers?: number) {
  useAgentStore.getState().updateActivity(agentId, "online", { runningWorkers });
}

function primeRunningWorkers() {
  useServerStore.setState({
    current: {
      id: SERVER_ID,
      name: fixtureData.server.name,
      avatarUrl: null,
      slug: fixtureData.server.slug,
      ownerId: OWNER.id,
      onboardingAgentId: null,
      hideHumansFromMembers: false,
      plan: "pro",
      role: "owner",
    },
  } as never);
  useAuthStore.setState({ user: { id: OWNER.id, name: OWNER.name, displayName: OWNER.displayName, email: OWNER.email } } as never);
  useMachineStore.setState({ machines: [MACHINE], loading: false, loadStatus: "loaded", loadError: false, loadMachines: async () => {} } as never);
  useAgentStore.setState({ agents: [BUSY, FREE], agentActivities: {}, loading: false, loadAgents: async () => {} } as never);
  pushOnline(BUSY.id, 2);
  pushOnline(FREE.id);
  pushOnline(PEER.id, 1);
}

const entry = (row: Agent): MemberEntry => ({ kind: "agent", id: row.id, name: row.displayName || row.name, handle: row.name, agent: row });
const MACHINES_BY_ID: ReadonlyMap<string, Machine> = new Map([[MACHINE.id, MACHINE]]);
const ignore = () => {};
const MEMBER_ENTRIES: MemberEntry[] = [entry(BUSY), entry(FREE)];

function MembersRows() {
  return (
    <div className="w-[880px]">
      <MembersAgentGroup heading={null} entries={MEMBER_ENTRIES} machinesById={MACHINES_BY_ID} showComputer showColumnHeadings openKey={null} onOpen={ignore} />
    </div>
  );
}

function ProfileChips() {
  return (
    <div className="flex w-[360px] flex-col gap-3 p-4">
      {[BUSY, FREE].map((row) => (
        <div key={row.id} className="flex flex-col gap-1">
          <span className="text-caption text-foreground">{row.displayName}</span>
          <AgentStatusBadge agentId={row.id} showDetail fallbackStatus="active" />
        </div>
      ))}
    </div>
  );
}

/**
 * The DM head as ChatPanel lays it out for an agent DM: the name, AgentDMStatus and, when the DM's Activity is
 * muted, the bell, in AgentConversationHeading with who can see it after them. All texts share one baseline
 * and the bell is centred on the row (#proj-raft-ui:#335); the case is wider than md so the head is one line.
 */
function DmHeaders() {
  return (
    <div className="flex w-[640px] flex-col">
      {[{ row: BUSY, muted: false }, { row: FREE, muted: false }, { row: FREE, muted: true }].map(({ row, muted }) => (
        <div key={`${row.id}-${muted}`} className="flex h-12 items-center gap-2 border-b border-border px-4">
          <AgentConversationHeading agentName={row.displayName ?? row.name} side="private">
            <PanelTitle render={<span className="min-w-0 truncate" />}>{row.displayName ?? row.name}</PanelTitle>
            <AgentDMStatus agentId={row.id} />
            {muted ? <ActivityMutedBadge /> : null}
          </AgentConversationHeading>
        </div>
      ))}
    </div>
  );
}

/** A joint channel's member rows (ChannelMembers' renderAgentRow): another server's agent first, then this server's. */
function JointMemberRows() {
  const row = (member: Agent) => {
    const origin = memberOrigin(member, SERVER_ID, [PEER_SERVER]);
    return (
      <ChannelMemberRow
        key={member.id}
        type="agent"
        agentId={member.id}
        agentAvatarUrl={member.avatarUrl}
        agentFallbackActivity="online"
        name={<MemberRowName name={member.displayName || member.name} origin={origin} />}
        avatarCorner={<AvatarOriginCorner origin={origin} />}
        secondary={<AgentActivityInfo agentId={member.id} fallbackStatus={member.status} serverId={member.serverId} />}
      />
    );
  };
  return <div className="flex w-[360px] flex-col py-2">{row(PEER)}{row(FREE)}</div>;
}

const SURFACES: Record<Surface, () => ReactNode> = {
  "members-row": MembersRows,
  "profile-chip": ProfileChips,
  "dm-header": DmHeaders,
  "joint-member-row": JointMemberRows,
};

export function AgentRunningWorkersCase({ caseId }: { caseId: AgentRunningWorkersCaseId }) {
  useMemo(() => primeRunningWorkers(), []);
  const Surface = SURFACES[surfaceOf(caseId)];
  return (
    <main className="min-h-dvh bg-layer-canvas p-6 font-display text-foreground">
      <div data-visual-case={caseId} className="inline-block bg-layer-canvas">
        <Surface />
      </div>
    </main>
  );
}
