import { useState } from "react";
import { AgentActivityInfo } from "../src/components/agent/channelMemberParts";
import { AgentRuntimeRetiredNotice } from "../src/components/agent/AgentRuntimeRetiredNotice";
import { ChannelMemberRow } from "../src/components/channel/ChannelMemberList";
import { AgentStatusBadge } from "../src/features/agent/AgentStatusBadge";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useMachineStore } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";

// An agent on a retired runtime (the old Kimi CLI): the server refuses its
// starts and says so in the agent list (`blockedReason: runtime_retired`).
//   member-row       the member list row: the short words on the error light
//   profile-status   the profile's status chip, the sentence and Change runtime (owner view)
//   update-computer  its Computer reports no Kimi Code (too old): the sentence
//                    leads with updating it and the action opens the Computer
//   dm-notice        the notice above its DM's composer, with Change runtime
// Each has a .dark twin (the case's `?theme=dark`).

type RuntimeRetiredSurface = "member-row" | "profile-status" | "update-computer" | "dm-notice";

const CASE_SURFACES = {
  "components.members.agent-runtime-retired.member-row": "member-row",
  "components.members.agent-runtime-retired.member-row.dark": "member-row",
  "components.members.agent-runtime-retired.profile-status": "profile-status",
  "components.members.agent-runtime-retired.profile-status.dark": "profile-status",
  "components.members.agent-runtime-retired.update-computer": "update-computer",
  "components.members.agent-runtime-retired.update-computer.dark": "update-computer",
  "components.channel.agent-runtime-retired.dm-notice": "dm-notice",
  "components.channel.agent-runtime-retired.dm-notice.dark": "dm-notice",
} as const satisfies Record<string, RuntimeRetiredSurface>;

export const RUNTIME_RETIRED_CASE_IDS = Object.keys(CASE_SURFACES) as ReadonlyArray<keyof typeof CASE_SURFACES>;

export function isRuntimeRetiredCase(caseId: string): caseId is keyof typeof CASE_SURFACES {
  return Object.hasOwn(CASE_SURFACES, caseId);
}

const AGENT_ID = "visual-retired-kimi-agent";
const MACHINE_ID = "visual-retired-machine";
const OWNER_ID = "visual-retired-owner";

function primeStores(computerTooOld: boolean) {
  useServerStore.setState({ current: { id: "visual-retired-server", slug: "acme", name: "Acme", role: "member" } } as never);
  useAuthStore.setState({ user: { id: OWNER_ID } } as never);
  useMachineStore.setState({
    machines: [{ id: MACHINE_ID, name: "studio-mac", status: "online", runtimes: computerTooOld ? ["kimi", "claude"] : ["kimi", "kimi-sdk", "claude"] }],
  } as never);
  useAgentStore.setState({
    agents: [{
      id: AGENT_ID, name: "moonshot", displayName: "Moonshot", avatarUrl: null, description: null, status: "active", model: "",
      runtime: "kimi", serverRole: "member", executionMode: "byoc", envVars: null, machineId: MACHINE_ID, reasoningEffort: null,
      // The viewer created it: the owner view, with Change runtime.
      creatorType: "user", creatorId: OWNER_ID,
      blockedReason: "runtime_retired",
    }],
    agentActivities: { [AGENT_ID]: { activity: "offline", activityDetail: "", detailKind: "none" } },
  } as never);
}

function noop() {}

export function RuntimeRetiredCase({ caseId }: { caseId: keyof typeof CASE_SURFACES }) {
  const surface: RuntimeRetiredSurface = CASE_SURFACES[caseId];
  useState(() => {
    primeStores(surface === "update-computer");
    return true;
  });
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <section data-visual-case={caseId} className="w-full px-5 py-4">
        {surface === "member-row" ? (
          <ChannelMemberRow
            type="agent"
            agentId={AGENT_ID}
            name="Moonshot"
            secondary={<AgentActivityInfo agentId={AGENT_ID} fallbackStatus="active" />}
            onRowClick={noop}
          />
        ) : surface === "dm-notice" ? (
          <AgentRuntimeRetiredNotice agentId={AGENT_ID} />
        ) : (
          <AgentStatusBadge agentId={AGENT_ID} fallbackStatus="active" showDetail onOpenModelSettings={noop} />
        )}
      </section>
    </main>
  );
}
