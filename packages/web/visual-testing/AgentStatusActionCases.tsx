import { useState } from "react";
import { useIntl } from "react-intl";
import type { AgentHostedRuntimeSummary, HostedRuntimeModelsView, Readiness } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { HostedRuntimeStatus } from "../src/components/agent/HostedRuntimeStatus";
import { AgentRuntimeErrorNotice } from "../src/features/agent/AgentRuntimeErrorNotice";
import { AgentStatusBadge } from "../src/features/agent/AgentStatusBadge";
import { hostedRuntimeModelsPath } from "../src/components/agent/HostedModelChoice";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useMachineStore } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// The actions that operate on an agent's status (Kirby, UI audit group A):
// each is an outline Button right after its status (8px), no taller than the
// status chip; when the line runs out of room the text shrinks (ends in "…",
// full text in its tooltip), the button never shrinks or wraps.
//   1. a live session whose model the runtime no longer offers (advisory):
//      Change model on the chip's line, the sentence on its own line below
//   2. stuck on a tool call with a long name: Stop current turn right after
//      the stuck line, one line
//   3. the out-of-credit banner: View model settings is an outline Button
//   4. a hosted agent whose provider refused the model: "Retry with {model}"
//      at most the card's width, only the model's name shrinking
// Narrow (390px) and wide (1280px) twins.

export const AGENT_STATUS_ACTION_CASE_IDS = [
  "components.members.agent-status-actions.narrow",
  "components.members.agent-status-actions.wide",
] as const;

const NOW = fixtureData.locale.nowEpochMillis;
const MINUTE = 60_000;
const MACHINE_ID = "visual-status-actions-machine";
const ADVISORY_AGENT_ID = "visual-status-actions-advisory";
const STUCK_AGENT_ID = "visual-status-actions-stuck";
const LONG_MODEL_LABEL = "DeepSeek V4 Flash Reasoning, extended context preview (2026-11)";

const ADVISORY_READINESS: Readiness = {
  state: "advisory",
  primary: {
    resource: { kind: "model", key: "shared:antigravity", model: "gemini-4-neon" },
    code: "model_unavailable",
    behaviour: "advisory",
    since: NOW - 10 * MINUTE,
    params: { model: "gemini-4-neon" },
  },
  scope: "agent",
  actor: "agent_owner",
  actorName: "Agnes",
  also: [],
};

function agent(id: string, name: string, runtime: string, model: string, readiness?: Readiness) {
  return {
    id, name, displayName: name[0]!.toUpperCase() + name.slice(1), avatarUrl: null, description: null, status: "active",
    model, runtime, serverRole: "member", executionMode: "byoc", envVars: null, machineId: MACHINE_ID,
    reasoningEffort: null, creatorType: "user", creatorId: "visual-user", ...(readiness ? { readiness } : {}),
  };
}

const HOSTED_SUMMARY: AgentHostedRuntimeSummary = {
  provider: "antiproton",
  state: "failed",
  providerAgentId: null,
  syncPending: false,
  push: null,
  lastError: { code: "unknown_model", message: "The provider no longer offers this model.", httpStatus: 400, at: new Date(NOW - 2 * MINUTE).toISOString() },
  attemptCount: 1,
  nextAttemptAt: null,
  activatedAt: null,
  retryNeedsModel: true,
};

const HOSTED_MODELS: HostedRuntimeModelsView = { models: [], default: "deepseek-flash", defaultLabel: LONG_MODEL_LABEL, locked: false };

function prime() {
  useServerStore.setState({ current: { id: "visual-server", slug: "team", name: "Team", role: "admin" } } as never);
  useAuthStore.setState({ user: { id: "visual-user" } } as never);
  useMachineStore.setState({ machines: [{ id: MACHINE_ID, name: "Dev Box", status: "online", runtimes: ["antigravity", "claude"] }] } as never);
  useAgentStore.setState((state) => ({
    agents: [
      ...state.agents.filter((entry) => entry.id !== ADVISORY_AGENT_ID && entry.id !== STUCK_AGENT_ID),
      agent(ADVISORY_AGENT_ID, "muse", "antigravity", "gemini-4-neon", ADVISORY_READINESS),
      agent(STUCK_AGENT_ID, "otter", "claude", "claude-opus-5-5"),
    ],
    agentActivities: {
      ...state.agentActivities,
      [ADVISORY_AGENT_ID]: { activity: "online", activityDetail: "", detailKind: "idle" },
      [STUCK_AGENT_ID]: {
        activity: "working", activityDetail: "", detailKind: "running_command",
        toolStuck: {
          toolName: "mcp__raft_reconciler__wait_for_computer_daemon_handshake_and_lease_renewal",
          toolDetailKind: "running_command",
          startedAtMs: NOW - 14 * MINUTE,
          quietSinceMs: NOW - 12 * MINUTE,
          thresholdMs: 5 * MINUTE,
          queuedMessages: 3,
        },
      },
    },
  }) as never);
  api.get = (async (url: string) => {
    if (url === hostedRuntimeModelsPath("antiproton")) return { data: HOSTED_MODELS };
    return { data: [] };
  }) as typeof api.get;
}

function noop() {}
const noopAsync = async () => {};
const diagnosticInfo = () => "agent: otter\nerror: 402 insufficient credit";

export function AgentStatusActionCase({ caseId }: { caseId: string }) {
  const { formatMessage } = useIntl();
  useState(() => {
    prime();
    return true;
  });
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <section data-visual-case={caseId} className="flex w-full flex-col gap-4 px-5 py-4">
        <div className="rounded-container border border-line-hairline p-4">
          <AgentStatusBadge agentId={ADVISORY_AGENT_ID} showDetail onOpenModelSettings={noop} />
        </div>
        <div className="rounded-container border border-line-hairline p-4">
          <AgentStatusBadge agentId={STUCK_AGENT_ID} showDetail onStop={noop} />
        </div>
        <AgentRuntimeErrorNotice
          errorText={formatMessage({ id: "agent.runtimeError.billingExhausted" })}
          canViewDetails
          runtimeErrorKind="billingExhausted"
          agentTitle="Otter"
          getDiagnosticInfo={diagnosticInfo}
          onOpenModelSettings={noop}
          showAskAdmin
        />
        <div className="rounded-container border border-line-hairline p-4">
          <HostedRuntimeStatus summary={HOSTED_SUMMARY} onRetry={noopAsync} />
        </div>
      </section>
    </main>
  );
}
