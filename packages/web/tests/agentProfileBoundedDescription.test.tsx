import assert from "node:assert/strict";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AgentProfileInfo } from "../src/features/agent/AgentProfileInfo";
import type { Agent } from "../src/store/agentStore";
import api from "../src/api/client";
import { TestIntlProvider } from "./helpers/intl";

// An agent of another server (opened from a joint channel) comes with
// `description: null` for a viewer outside its home server: the viewer may not
// see it, which says nothing about whether it has one. Its profile leaves the
// Description section out instead of saying "No description"; an agent of
// this server with no description still says so (#proj-raft-ui:1ff2ecb1).

function agent(description: string | null): Agent {
  return {
    id: "agent-1", serverId: "server-1", name: "sage", displayName: "Sage", avatarUrl: null, description, status: "active",
    model: "gpt-5.2", runtime: "codex", reasoningEffort: null, executionMode: "cloud", envVars: null,
    machineId: null, creatorType: null, creatorId: null, creator: null, createdAgents: [], deletedAt: null,
    createdAt: new Date(0).toISOString(),
  } as Agent;
}

function renderProfile(description: string | null, showOperationalInfo: boolean) {
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <AgentProfileInfo agent={agent(description)} canManageAgent={false} canChangeAgentRole={false} showOperationalInfo={showOperationalInfo} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

const originalGet = api.get;
beforeEach(() => {
  api.get = (() => new Promise(() => {})) as typeof api.get;
});
afterEach(() => {
  cleanup();
  api.get = originalGet;
});

test("a bounded profile with no description leaves the Description section out", () => {
  renderProfile(null, false);
  assert.ok(screen.queryByText("Description") === null, "no Description section");
  assert.ok(screen.queryByText("No description") === null, "no \"No description\" line");
});

test("a bounded profile shows a description it was given", () => {
  renderProfile("Reviews pull requests.", false);
  assert.ok(screen.getByText("Description"));
  assert.ok(screen.getByText("Reviews pull requests."));
});

test("a full profile with no description still says so", () => {
  renderProfile(null, true);
  assert.ok(screen.getByText("Description"));
  assert.ok(screen.getByText("No description"));
});
