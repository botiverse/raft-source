import { useState } from "react";
import type { ReactNode } from "react";
import { PanelTitle, SidebarItem } from "@botiverse/raft-ui";
import type { Readiness } from "@botiverse/raft-shared";
import { AgentActivityStatus, AgentActivityStatusDetail } from "../src/components/agent/channelMemberParts";
import { AgentRuntimeSignInRowAction } from "../src/components/agent/AgentRuntimeSignInRowAction";
import { ChannelMemberRoleAndActions, ChannelMemberRow } from "../src/components/channel/ChannelMemberList";
import { AgentDMStatus } from "../src/features/channel/AgentDMStatus";
import { AGENT_DM_NAME_ROW } from "../src/features/channel/agentDmNameRow";
import { MembersAgentGroup } from "../src/features/members/MembersAgentList";
import type { MemberEntry } from "../src/features/members/membersPageModel";
import { AgentDmRow } from "../src/features/sidebar/rows/AgentDmRow";
import { SidebarAgentActivityBadge } from "../src/features/sidebar/rows/SidebarAgentActivityBadge";
import { SidebarAgentMeta } from "../src/features/sidebar/rows/SidebarAgentMeta";
import { SidebarPeerRowBody } from "../src/features/sidebar/rows/SidebarPeerRowBody";
import type { SidebarBrowserInUse } from "../src/features/sidebar/rows/SidebarBrowserInUseMark";
import AvatarSlot from "../src/components/ui/AvatarSlot";
import type { Agent } from "../src/store/agentStore";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import type { Machine } from "../src/store/machineStore";
import { useMachineStore } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import { runtimeAuthClient } from "../src/utils/runtimeAuthClient";
import type { RuntimeAuthView } from "../src/utils/runtimeAuthClient";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// An agent's status line and what acts on it (Kirby, UI audit #710 group B),
// on the surfaces that say it in a line of text:
//   1. a DM's header for an agent whose runtime needs a sign-in, seen by
//      someone who can sign in on its Computer: Sign in right after the status
//   2. the channel member list: the same agent (Sign in on its status line,
//      not at the row's far end), and one whose account needs verification
//   3. the sidebar's agent rows, a 240px sidebar and a phone's full width: the
//      status on the right gives way before the agent's name; its dot stays.
//      The 240px one adds two rows with marks beside the status: unread with
//      a mention, and a mention, the browser's camera and a draft
//   4. Members › Agents: an agent with a long name beside its Status column
// Narrow (390px) and wide (1280px) twins.

export const AGENT_STATUS_LINE_CASE_IDS = [
  "components.members.agent-status-lines.narrow",
  "components.members.agent-status-lines.wide",
] as const;

const NOW = fixtureData.locale.nowEpochMillis;
const SERVER_ID = fixtureData.server.id;
const VIEWER = fixtureData.humans.owner;
const MACHINE_ID = "visual-status-lines-machine";

const MACHINE = {
  id: MACHINE_ID,
  name: "studio-mac",
  status: "online",
  runtimes: ["kimi-sdk", "claude"],
  isComputer: true,
  computerAttachedByCurrentUser: true,
  controlledByCurrentUser: true,
  userId: VIEWER.id,
} as unknown as Machine;

const VERIFY_READINESS: Readiness = {
  state: "blocked",
  primary: {
    resource: { kind: "login", key: "shared:claude" },
    code: "verification_required",
    behaviour: "blocked",
    since: NOW - 30 * 60_000,
  },
  scope: "computer",
  actor: "computer_owner",
  actorName: "artin",
  also: [],
};

function agent(id: string, name: string, displayName: string, over: Partial<Agent> = {}): Agent {
  return {
    id, serverId: SERVER_ID, name, displayName, avatarUrl: "pixel:robot", description: null, status: "active",
    runtime: "claude", model: "claude-opus-4-7", executionMode: "byoc", envVars: null, machineId: MACHINE_ID,
    reasoningEffort: null, blockedReason: null, deletedAt: null, creatorType: "user", creatorId: VIEWER.id,
    ...over,
  } as unknown as Agent;
}

/** Its start waits for Kimi Code's sign-in on studio-mac. */
const SIGN_IN = agent("visual-status-lines-cindy", "cindy", "Cindy", { status: "inactive", runtime: "kimi-sdk", model: "" });
/** Its Computer's Claude Code account needs verification. */
const VERIFY = agent("visual-status-lines-archimedes", "archimedes", "Archimedes Longfellow", { description: "Reviews pull requests", readiness: VERIFY_READINESS } as Partial<Agent>);
/** Online, with a long name. */
const LONG = agent("visual-status-lines-bartholomew", "bartholomew", "Bartholomew Fitzgerald-Montgomery the Third", { description: "Keeps the release notes" });
/** Online, a short name, for comparison. */
const SAGE = agent("visual-status-lines-sage", "sage", "Sage", { runtime: "codex", model: "gpt-5.5" });

const SIGNED_OUT_VIEW: RuntimeAuthView = {
  status: { collectedAt: new Date(NOW).toISOString(), runtimes: { kimi: { kind: "logged_out" } as never } },
  availability: "ok",
  runtimes: ["claude", "kimi"],
  canAct: true,
} as RuntimeAuthView;

function prime() {
  useServerStore.setState({ current: { id: SERVER_ID, slug: fixtureData.server.slug, name: fixtureData.server.name, role: "owner" } } as never);
  useAuthStore.setState({ user: { id: VIEWER.id, name: VIEWER.name, displayName: VIEWER.displayName, email: VIEWER.email } } as never);
  useMachineStore.setState({ machines: [MACHINE], loading: false, loadStatus: "loaded", loadError: false, loadMachines: async () => {} } as never);
  useAgentStore.setState({
    agents: [SIGN_IN, VERIFY, LONG, SAGE],
    agentActivities: {
      [SIGN_IN.id]: { activity: "offline", activityDetail: "", detailKind: "runtime_unavailable", spawnFailure: { reason: "runtime_login_required" } },
      [VERIFY.id]: { activity: "online", activityDetail: "", detailKind: "idle" },
      [LONG.id]: { activity: "online", activityDetail: "", detailKind: "idle" },
      [SAGE.id]: { activity: "online", activityDetail: "", detailKind: "idle" },
    },
    loading: false,
    loadAgents: async () => {},
  } as never);
  // The Computer says Kimi Code is signed out, and the viewer may sign in there.
  runtimeAuthClient.read = (async () => SIGNED_OUT_VIEW) as typeof runtimeAuthClient.read;
  runtimeAuthClient.watch = (() => () => {}) as typeof runtimeAuthClient.watch;
  runtimeAuthClient.onLogin = (() => () => {}) as typeof runtimeAuthClient.onLogin;
}

/** Each row's role tag at its far end ("Channel admin"). */
const CHANNEL_ADMIN = "admin" as const;

function noop() {}
const noLongPress = (() => ({})) as never;

function Caption({ children }: { children: ReactNode }) {
  return <p className="text-caption text-foreground">{children}</p>;
}

/** The DM head's name row as ChatPanel lays it out for an agent DM: the name, then AgentDMStatus. */
function DmHeader() {
  return (
    <div className="flex h-12 min-w-0 items-center gap-3 rounded-container border border-line-hairline px-4">
      <div className={AGENT_DM_NAME_ROW}>
        <PanelTitle render={<span className="min-w-0 truncate" />}>{SIGN_IN.displayName}</PanelTitle>
        <AgentDMStatus agentId={SIGN_IN.id} />
      </div>
    </div>
  );
}

/** The channel member list's agent rows as ChannelMembers' members page draws them (the row is the profile button). */
function ChannelMemberRows() {
  const row = (member: Agent) => (
    <ChannelMemberRow
      key={member.id}
      type="agent"
      agentId={member.id}
      agentAvatarUrl={member.avatarUrl}
      agentFallbackActivity={member.status === "active" ? "online" : "offline"}
      name={member.displayName}
      status={<AgentActivityStatus agentId={member.id} fallbackStatus={member.status} serverId={member.serverId} />}
      statusDetail={<AgentActivityStatusDetail agentId={member.id} fallbackStatus={member.status} serverId={member.serverId} />}
      onRowClick={noop}
      statusAction={<AgentRuntimeSignInRowAction agentId={member.id} fallbackStatus={member.status} />}
      trailing={<ChannelMemberRoleAndActions role={CHANNEL_ADMIN} actions={null} />}
    />
  );
  return <div className="flex w-full max-w-[400px] flex-col rounded-container border border-line-hairline py-2">{row(SIGN_IN)}{row(VERIFY)}{row(LONG)}</div>;
}

const CAMERA_IN_USE: SidebarBrowserInUse = { media: ["camera"], audible: false, muted: false };

/**
 * The account-needs-verification agent's row body (AgentDmRow's) with the
 * marks a row can carry beside its status: unread with a mention (the count
 * stands in for the status), and a mention, the built-in browser's camera
 * and a draft, no unread (the status after the marks).
 */
function MarkedStatusRow({ unread, hasDraft, browserInUse }: { unread: number; hasDraft: boolean; browserInUse: SidebarBrowserInUse | null }) {
  return (
    <SidebarItem className="w-full">
      <SidebarPeerRowBody
        avatar={<AvatarSlot context="sidebar-list" type="agent" agentAvatarUrl={VERIFY.avatarUrl} badge={<SidebarAgentActivityBadge agentId={VERIFY.id} />} />}
        displayName={VERIFY.displayName}
        description={VERIFY.description}
        unread={unread}
        mentioned
        hasDraft={hasDraft}
        browserInUse={browserInUse}
        agentMeta={<SidebarAgentMeta agentId={VERIFY.id} runtime={VERIFY.runtime} />}
      />
    </SidebarItem>
  );
}

function SidebarRows({ className, marks = false }: { className: string; marks?: boolean }) {
  return (
    <div className={`flex flex-col gap-0.5 rounded-container border border-line-hairline bg-layer-sidebar py-2 ${className}`}>
      {[VERIFY, SIGN_IN, LONG, SAGE].map((row) => (
        <AgentDmRow
          key={row.id}
          agent={row}
          dmId={undefined}
          selected={false}
          menuOpen={false}
          onSelect={noop}
          onContextMenu={noop}
          makeLongPress={noLongPress}
        />
      ))}
      {marks ? (
        <>
          <MarkedStatusRow unread={3} hasDraft={false} browserInUse={null} />
          <MarkedStatusRow unread={0} hasDraft browserInUse={CAMERA_IN_USE} />
        </>
      ) : null}
    </div>
  );
}

const entry = (row: Agent): MemberEntry => ({ kind: "agent", id: row.id, name: row.displayName || row.name, handle: row.name, agent: row });
const MEMBER_ENTRIES: MemberEntry[] = [entry(LONG), entry(VERIFY), entry(SAGE)];
const MACHINES_BY_ID: ReadonlyMap<string, Machine> = new Map([[MACHINE_ID, MACHINE]]);

export function AgentStatusLineCase({ caseId }: { caseId: string }) {
  useState(() => {
    prime();
    return true;
  });
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <section data-visual-case={caseId} className="flex w-full flex-col gap-3 px-5 py-4">
        <Caption>DM header</Caption>
        <DmHeader />
        <Caption>Channel members</Caption>
        <ChannelMemberRows />
        <Caption>Sidebar</Caption>
        <div className="flex flex-wrap items-start gap-4">
          <SidebarRows className="w-[240px]" marks />
          <SidebarRows className="w-full max-w-[390px]" />
        </div>
        <Caption>Members › Agents</Caption>
        {/* The whole page's width, and a 900px list (Runtime, Model and Computer shown, Reasoning hidden). */}
        <div className="-mx-5 flex flex-col gap-4">
          <MembersAgentGroup heading={null} entries={MEMBER_ENTRIES} machinesById={MACHINES_BY_ID} showComputer showColumnHeadings openKey={null} onOpen={noop} />
          <div className="w-[900px] max-w-full">
            <MembersAgentGroup heading={null} entries={MEMBER_ENTRIES} machinesById={MACHINES_BY_ID} showComputer showColumnHeadings openKey={null} onOpen={noop} />
          </div>
        </div>
      </section>
    </main>
  );
}
