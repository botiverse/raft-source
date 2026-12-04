import assert from "node:assert/strict";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AgentProfileInfo } from "../src/features/agent/AgentProfileInfo";
import { useAgentStore } from "../src/store/agentStore";
import type { Agent } from "../src/store/agentStore";
import api from "../src/api/client";
import { TestIntlProvider } from "./helpers/intl";

const FALLBACK_HINT = "Fast mode wasn't available for this session";

function makeAgent(modeKind: "fast" | "default"): Agent {
  return {
    id: "agent-fast-check",
    serverId: "server-1",
    name: "claude-check",
    displayName: "Claude Check",
    avatarUrl: null,
    description: null,
    status: "active",
    model: "claude-opus-5-5",
    runtime: "claude",
    reasoningEffort: null,
    executionMode: "local",
    envVars: null,
    runtimeConfig: {
      version: 1,
      runtime: "claude",
      provider: { kind: "default" },
      model: { kind: "preset", id: "claude-opus-5-5" },
      mode: { kind: modeKind },
      reasoningEffort: null,
      envVars: null,
    },
    machineId: null,
    creatorType: null,
    creatorId: null,
    creator: null,
    createdAgents: [],
    deletedAt: null,
    createdAt: new Date(0).toISOString(),
  } as Agent;
}

function renderProfile(agent: Agent) {
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <AgentProfileInfo agent={agent} canManageAgent={false} canChangeAgentRole={false} showOperationalInfo />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

const originalGet = api.get;
beforeEach(() => {
  api.get = (() => new Promise(() => {})) as typeof api.get;
  useAgentStore.setState({ agentActivities: {} });
});
afterEach(() => {
  cleanup();
  api.get = originalGet;
  useAgentStore.setState({ agentActivities: {} });
});

test("Mode row shows Default with the muted fallback note when fast mode fell back in the current session", () => {
  useAgentStore.setState({
    agentActivities: {
      "agent-fast-check": { activity: "online", detail: "", serviceTier: "default" },
    },
  });
  renderProfile(makeAgent("fast"));

  const hint = screen.getByText(FALLBACK_HINT);
  assert.ok(hint.parentElement?.textContent?.includes("Default"), "fallback hint sits in the Mode value alongside Default");
  assert.ok(screen.queryByText("Fast mode") === null, "does not claim Fast mode");
});

test("Mode row hides the fallback note when the session got fast mode, is offline, or uses default mode", () => {
  useAgentStore.setState({
    agentActivities: {
      "agent-fast-check": { activity: "online", detail: "", serviceTier: "fast" },
    },
  });
  renderProfile(makeAgent("fast"));
  assert.ok(screen.getByText("Fast mode"));
  assert.ok(screen.queryByText(FALLBACK_HINT) === null, "no fallback hint when live tier is fast");
  cleanup();

  useAgentStore.setState({
    agentActivities: {
      "agent-fast-check": { activity: "offline", detail: "", serviceTier: "default" },
    },
  });
  renderProfile(makeAgent("fast"));
  assert.ok(screen.getByText("Fast mode"));
  assert.ok(screen.queryByText(FALLBACK_HINT) === null, "no fallback hint when offline");
  cleanup();

  useAgentStore.setState({
    agentActivities: {
      "agent-fast-check": { activity: "online", detail: "", serviceTier: "default" },
    },
  });
  renderProfile(makeAgent("default"));
  assert.ok(screen.queryByText(FALLBACK_HINT) === null, "no fallback hint when configured mode is default");
});
