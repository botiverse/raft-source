import { useState } from "react";
import api from "../src/api/client";
import { AgentUsageTab } from "../src/features/agent/AgentUsageTab";
import { useServerStore } from "../src/store/serverStore";
import { AGENT_USAGE_FIXTURE_AGENTS, agentUsageFixtureResponse } from "./agent-usage/agentUsageFixture";

// The agent panel's Usage tab on a phone (Agent page › Usage), compared with the app's
// MembersAgentUsageTab over the same fixture (agent-usage/agentUsageFixture.ts; the app ports it in
// AgentUsageVisualFixture.kt). api.get answers the usage read; the capture's pinned clock
// (fixtureData.locale.nowEpochMillis) is "today", and the fixture's as-of is 11:00 UTC that day.
// The default view: the last 7 days, cache reads off, no day picked.
//   .usage        the Codex agent: one model, reasoning inside output, no cache write, a context window
//   .usage.mixed  the mixed agent: Claude models and a Built-in model that reports turns only

export const AGENT_USAGE_TAB_CASE_IDS = ["components.members.agent-detail.usage", "components.members.agent-detail.usage.mixed"] as const;
export type AgentUsageTabCaseId = (typeof AGENT_USAGE_TAB_CASE_IDS)[number];

const SERVER_ID = "visual-usage-server";

function prime() {
  useServerStore.setState((state) => ({ current: state.current ?? ({ id: SERVER_ID, name: "Visual", slug: "visual", role: "owner" } as never) }));
  const asOf = `${new Date().toISOString().slice(0, 10)}T11:00:00.000Z`;
  api.get = (async (url: string, config?: { params?: { from: string; to: string; agents: string } }) => {
    if (url.endsWith("/agent-usage") && config?.params) return { data: agentUsageFixtureResponse(config.params, asOf) };
    throw new Error(`no fixture for ${url}`);
  }) as typeof api.get;
}

export function AgentUsageTabCase({ caseId }: { caseId: AgentUsageTabCaseId }) {
  useState(() => {
    prime();
    return true;
  });
  const agentId = caseId === "components.members.agent-detail.usage.mixed" ? AGENT_USAGE_FIXTURE_AGENTS.mixed : AGENT_USAGE_FIXTURE_AGENTS.codex;
  return (
    <div data-visual-case={caseId} className="flex h-screen w-full min-w-0 flex-col bg-layer-canvas font-display text-foreground">
      <AgentUsageTab agentId={agentId} />
    </div>
  );
}
