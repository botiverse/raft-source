import { useState } from "react";
import type { ReactNode } from "react";
import { PanelTitle } from "@botiverse/raft-ui";
import type { ReadinessAttention } from "@botiverse/raft-shared";
import { AgentActivityStatus, AgentActivityStatusDetail } from "../src/components/agent/channelMemberParts";
import { AgentRuntimeSignInRowAction } from "../src/components/agent/AgentRuntimeSignInRowAction";
import { ChannelMemberRoleAndActions, ChannelMemberRow } from "../src/components/channel/ChannelMemberList";
import ProfilePreviewCardContent from "../src/components/message/ProfilePreviewCardContent";
import { ComputersAttentionSummary } from "../src/features/computer/ComputersAttentionSummary";
import { AgentDMStatus } from "../src/features/channel/AgentDMStatus";
import { MembersAgentGroup } from "../src/features/members/MembersAgentList";
import type { MemberEntry } from "../src/features/members/membersPageModel";
import type { Agent } from "../src/store/agentStore";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import type { Machine } from "../src/store/machineStore";
import { useMachineStore } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// The Computers page's notice and an agent's status links (Kirby, UI audit
// #710 group E):
//   1. the notice above the Computers list: an account to verify on
//      elm-studio; do-runner-1's update required and birch-mbp offline are
//      left to their rows, which show them with their steps (#triage:#748)
//   2. a DM's header and the profile card of an agent whose Computer
//      (birch-mbp) is offline: "Computer offline" opens that Computer
//   3. the channel member list's row and Members › Agents for an agent on a
//      retired runtime (the old Kimi CLI), which can't be pressed there
// Narrow (390px) and wide (1280px) twins.

export const COMPUTERS_NOTICE_AND_LINKS_CASE_IDS = [
  "components.computers.notice-and-offline-links.narrow",
  "components.computers.notice-and-offline-links.wide",
] as const;

const SERVER_ID = fixtureData.server.id;
const VIEWER = fixtureData.humans.owner;

function machine(id: string, online: boolean, runtimes: string[], attention: ReadinessAttention): Machine {
  return {
    id, name: id, description: null, status: online ? "online" : "offline", runtimes, hostname: `${id}.local`, os: "linux",
    isComputer: true, computerAttachedByCurrentUser: true, controlledByCurrentUser: true, userId: VIEWER.id, attention,
  } as unknown as Machine;
}

// One thing to do on each of three Computers, as the server's summary sends them to an admin (every reason).
const MACHINES: Machine[] = [
  machine("elm-studio", true, ["claude", "kimi", "kimi-sdk"], {
    count: 1,
    items: [{
      code: "verification_required", resource: { kind: "login", key: "shared:claude" }, actor: "computer_owner", actorName: "Olive",
      action: "verify_account", agentIds: ["visual-notice-a", "visual-notice-b"], agentCount: 2,
    }],
    waitingAgents: 0,
  }),
  machine("do-runner-1", true, ["claude"], {
    count: 1,
    items: [{ code: "computer_update_required", resource: { kind: "computer" }, actor: "computer_owner", action: "update_computer", agentIds: ["visual-notice-c"], agentCount: 1 }],
    waitingAgents: 0,
  }),
  machine("birch-mbp", false, ["claude"], {
    count: 1,
    items: [{ code: "computer_offline", resource: { kind: "computer" }, actor: "computer_owner", action: "fix", agentIds: ["visual-notice-pico"], agentCount: 1 }],
    waitingAgents: 0,
  }),
];

function agent(id: string, name: string, displayName: string, over: Partial<Agent>): Agent {
  return {
    id, serverId: SERVER_ID, name, displayName, avatarUrl: "pixel:robot", description: null, status: "active",
    runtime: "claude", model: "", executionMode: "byoc", envVars: null, machineId: "elm-studio",
    reasoningEffort: null, blockedReason: null, deletedAt: null, creatorType: "user", creatorId: VIEWER.id, serverRole: "member",
    ...over,
  } as unknown as Agent;
}

/** On birch-mbp, which is offline: "Computer offline". */
const PICO = agent("visual-notice-pico", "pico", "Pico", { machineId: "birch-mbp", description: "Keeps the nightly builds green" });
/** On the old Kimi CLI, which the server retired. */
const MOONSHOT = agent("visual-notice-moonshot", "moonshot", "Moonshot", { runtime: "kimi", blockedReason: "runtime_retired" } as Partial<Agent>);

function prime() {
  useServerStore.setState({ current: { id: SERVER_ID, slug: fixtureData.server.slug, name: fixtureData.server.name, role: "owner" }, members: [] } as never);
  useAuthStore.setState({ user: { id: VIEWER.id, name: VIEWER.name, displayName: VIEWER.displayName, email: VIEWER.email } } as never);
  useMachineStore.setState({ machines: MACHINES, loading: false, loadStatus: "loaded", loadError: false, loadMachines: async () => {} } as never);
  useAgentStore.setState({
    agents: [PICO, MOONSHOT],
    agentActivities: {
      [PICO.id]: { activity: "offline", activityDetail: "", detailKind: "none" },
      [MOONSHOT.id]: { activity: "offline", activityDetail: "", detailKind: "none" },
    },
    trajectoryLogs: { [PICO.id]: [] },
    loadTrajectoryLog: async () => {},
    ensureAgentProfile: async () => {},
    loading: false,
    loadAgents: async () => {},
  } as never);
}

function noop() {}

/** The row's role tag at its far end (a plain member). */
const MEMBER_ROLE = "member" as const;

function Caption({ children }: { children: ReactNode }) {
  return <p className="text-caption text-foreground">{children}</p>;
}

/** The DM head's name row as ChatPanel lays it out for an agent DM: the name, then AgentDMStatus. */
function DmHeader() {
  return (
    <div className="flex h-12 min-w-0 items-center gap-3 rounded-container border border-line-hairline px-4">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <PanelTitle render={<span className="min-w-0 truncate" />}>{PICO.displayName}</PanelTitle>
        <AgentDMStatus agentId={PICO.id} />
      </div>
    </div>
  );
}

/** The hover card's body, in a card's frame (the popup's width). */
function ProfileCard() {
  return (
    <div className="w-[320px] max-w-full rounded-container border border-line-hairline bg-layer-raised">
      <ProfilePreviewCardContent mentionType="agent" mentionId={PICO.id} />
    </div>
  );
}

/** The channel member list's row as ChannelMembers' members page draws it (the row is the profile button). */
function ChannelMemberRows() {
  return (
    <div className="flex w-full max-w-[400px] flex-col rounded-container border border-line-hairline py-2">
      <ChannelMemberRow
        type="agent"
        agentId={MOONSHOT.id}
        agentAvatarUrl={MOONSHOT.avatarUrl}
        agentFallbackActivity="offline"
        name={MOONSHOT.displayName}
        status={<AgentActivityStatus agentId={MOONSHOT.id} fallbackStatus={MOONSHOT.status} serverId={MOONSHOT.serverId} />}
        statusDetail={<AgentActivityStatusDetail agentId={MOONSHOT.id} fallbackStatus={MOONSHOT.status} serverId={MOONSHOT.serverId} />}
        onRowClick={noop}
        statusAction={<AgentRuntimeSignInRowAction agentId={MOONSHOT.id} fallbackStatus={MOONSHOT.status} />}
        trailing={<ChannelMemberRoleAndActions role={MEMBER_ROLE} actions={null} />}
      />
    </div>
  );
}

const MEMBER_ENTRIES: MemberEntry[] = [{ kind: "agent", id: MOONSHOT.id, name: MOONSHOT.displayName ?? MOONSHOT.name, handle: MOONSHOT.name, agent: MOONSHOT }];
const MACHINES_BY_ID: ReadonlyMap<string, Machine> = new Map(MACHINES.map((each) => [each.id, each]));

export function ComputersNoticeAndLinksCase({ caseId }: { caseId: string }) {
  useState(() => {
    prime();
    return true;
  });
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <section data-visual-case={caseId} className="flex w-full flex-col gap-3 px-5 py-4">
        <Caption>Computers › the notice above the list</Caption>
        <div className="-mx-5 border-y border-line-hairline">
          <ComputersAttentionSummary />
        </div>
        <Caption>DM header</Caption>
        <DmHeader />
        <Caption>Profile card</Caption>
        <ProfileCard />
        <Caption>Channel members</Caption>
        <ChannelMemberRows />
        <Caption>Members › Agents</Caption>
        <div className="-mx-5">
          <MembersAgentGroup heading={null} entries={MEMBER_ENTRIES} machinesById={MACHINES_BY_ID} showComputer showColumnHeadings openKey={null} onOpen={noop} />
        </div>
      </section>
    </main>
  );
}
