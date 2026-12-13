import { useState } from "react";
import { useIntl } from "react-intl";
import type { HostedAgentModelView } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { AgentHostedRuntimeModel, hostedRuntimeModelPath } from "../src/components/agent/AgentHostedRuntimeModel";
import { AgentDetailPanel } from "../src/features/agent/AgentDetailPanel";
import { AgentRuntimeErrorNotice } from "../src/features/agent/AgentRuntimeErrorNotice";
import type { Agent } from "../src/store/agentStore";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useMachineStore } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";

// Notices with long text in an agent's profile (Kirby, UI audit group C): a
// text that runs out of room wraps or shrinks, a button never does.
//   1. the start-failure bar under the profile's head, after Start was
//      refused with a long reason (the case clicks Start): the whole reason
//      readable on a phone, and a close control that looks like one
//   2. a hosted agent's model field showing "Default (<long model name>)":
//      still cut off with no ellipsis at 390px. The closed field is raft-ui's
//      ComboboxInput, an <input> with no text-overflow or overflow title; that
//      goes upstream to raft-ui, not into a local patch
//   3. the out-of-credit banner: its title and body keep the banner's width;
//      View model settings goes under the text when it doesn't fit beside it
// Narrow (390px) and wide (1280px) twins.

export const AGENT_NOTICE_LONG_TEXT_CASE_IDS = [
  "components.members.agent-notices-long-text.narrow",
  "components.members.agent-notices-long-text.wide",
] as const;

const USER_ID = "visual-notices-user";
const MACHINE_ID = "visual-notices-machine";
const STOPPED_AGENT_ID = "visual-notices-stopped";
const HOSTED_AGENT_ID = "visual-notices-hosted";
const LONG_MODEL_LABEL = "DeepSeek V4 Flash Reasoning, extended context preview (2026-11)";
const LONG_START_REFUSAL = "This agent can't start on Dev Box yet: the Computer's daemon is older than the Claude Code runtime needs, so update the daemon on Dev Box from its settings and then start the agent again.";

const HOSTED_MODEL_VIEW: HostedAgentModelView = {
  models: [
    { id: "deepseek-flash", label: LONG_MODEL_LABEL },
    { id: "deepseek-pro", label: "DeepSeek V4 Pro" },
  ],
  default: "deepseek-flash",
  defaultLabel: LONG_MODEL_LABEL,
  model: "deepseek-flash",
  label: LONG_MODEL_LABEL,
  source: "default",
  locked: false,
} as HostedAgentModelView;

function stoppedAgent(): Agent {
  return {
    id: STOPPED_AGENT_ID, serverId: "visual-server", name: "otter", displayName: "Otter", avatarUrl: null, description: null,
    status: "stopped", model: "claude-opus-5-5", runtime: "claude", reasoningEffort: null, executionMode: "byoc",
    envVars: null, machineId: MACHINE_ID, creatorType: "user", creatorId: USER_ID, creator: null, createdAgents: [],
    deletedAt: null, createdAt: new Date(0).toISOString(), serverRole: "member",
  } as unknown as Agent;
}

function prime() {
  useServerStore.setState({ current: { id: "visual-server", slug: "team", name: "Team", role: "owner" } } as never);
  useAuthStore.setState({ user: { id: USER_ID, name: "agnes", displayName: "Agnes" } } as never);
  useMachineStore.setState({ machines: [{ id: MACHINE_ID, name: "Dev Box", status: "online", runtimes: ["claude"] }] } as never);
  useAgentStore.setState((state) => ({
    agents: [...state.agents.filter((entry) => entry.id !== STOPPED_AGENT_ID), stoppedAgent()],
    agentActivities: {
      ...state.agentActivities,
      [STOPPED_AGENT_ID]: { activity: "offline", activityDetail: "", detailKind: "idle" },
    },
    // The server refuses Start with a one-line reason the client may show.
    startAgent: async () => {
      throw { response: { status: 409, data: { error: LONG_START_REFUSAL } } };
    },
  }) as never);
  api.get = (async (url: string) => {
    if (url === hostedRuntimeModelPath(HOSTED_AGENT_ID)) return { data: HOSTED_MODEL_VIEW };
    return { data: [] };
  }) as typeof api.get;
}

function noop() {}
const diagnosticInfo = () => "agent: otter\nerror: 402 insufficient credit";

export function AgentNoticeLongTextCase({ caseId }: { caseId: string }) {
  const { formatMessage } = useIntl();
  const [agent] = useState(() => {
    prime();
    return stoppedAgent();
  });
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <section data-visual-case={caseId} className="flex w-full flex-col gap-4 px-5 py-4">
        {/* The case clicks here after Start, so no tooltip stays open over the panel. */}
        <p data-visual-neutral className="text-caption">Start refused · hosted model · out of credit</p>
        <div className="h-[340px] overflow-hidden rounded-container border border-line-hairline">
          <AgentDetailPanel agent={agent} onClose={noop} />
        </div>
        <div className="rounded-container border border-line-hairline">
          <AgentHostedRuntimeModel agentId={HOSTED_AGENT_ID} />
        </div>
        {/* As under the profile's head: the box clips the seam that closes the notice there. */}
        <div className="overflow-hidden rounded-container border border-line-hairline">
          <div className="-mb-px">
            <AgentRuntimeErrorNotice
              errorText={formatMessage({ id: "agent.runtimeError.billingExhausted" })}
              canViewDetails
              runtimeErrorKind="billingExhausted"
              agentTitle="Otter the very thorough release notes reviewer"
              getDiagnosticInfo={diagnosticInfo}
              onOpenModelSettings={noop}
              showAskAdmin
            />
          </div>
        </div>
      </section>
    </main>
  );
}
