// DOM behavior tests for #proj-runtime:#125 Fix #2 (early Retry button on quota_exhausted holds).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TooltipProvider } from "@botiverse/raft-ui";
import { MemoryRouter } from "react-router-dom";
import { afterEach, test } from "vitest";
import type { DeliveryHoldActivityDiagnostic, Readiness } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { useAgentStore } from "../src/store/agentStore";
import { useMachineStore } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import { useAuthStore } from "../src/store/authStore";
import { AgentStatusBadge } from "../src/features/agent/AgentStatusBadge";

const AGENT = "agent-agy";
const MACHINE = "machine-1";

function seedAgent(options: {
  deliveryHold?: DeliveryHoldActivityDiagnostic;
  readiness?: Readiness;
  resetCalls: Array<{ agentId: string; mode: string }>;
}) {
  useServerStore.setState({ current: { id: "server-1", slug: "team", name: "Team", role: "admin" } } as never);
  useAuthStore.setState({ user: { id: "user-admin" } } as never);
  useMachineStore.setState({ machines: [{ id: MACHINE, name: "Dev Box", status: "online", runtimes: ["antigravity"] }] } as never);
  useAgentStore.setState({
    agents: [{
      id: AGENT,
      name: "agy-agent",
      displayName: "Agy Agent",
      avatarUrl: null,
      description: null,
      status: "active",
      model: "gemini-3.8-pro",
      runtime: "antigravity",
      serverRole: "member",
      executionMode: "byoc",
      envVars: null,
      machineId: MACHINE,
      reasoningEffort: null,
      creatorType: "user",
      creatorId: "user-admin",
      ...(options.readiness ? { readiness: options.readiness } : {}),
    }],
    agentActivities: {
      [AGENT]: {
        activity: "online",
        activityDetail: "",
        detailKind: "idle",
        ...(options.deliveryHold ? { deliveryHold: options.deliveryHold } : {}),
      },
    },
    resetAgent: async (agentId: string, mode: string) => {
      options.resetCalls.push({ agentId, mode });
    },
  } as never);
}

afterEach(() => {
  cleanup();
  useAgentStore.setState(useAgentStore.getInitialState(), true);
  useMachineStore.setState({ machines: [] } as never);
});

function mount(node: ReactNode) {
  return render(
    <TestIntlProvider locale="en">
      <MemoryRouter><TooltipProvider>{node}</TooltipProvider></MemoryRouter>
    </TestIntlProvider>,
  );
}

test("deliveryHold quota_exhausted shows Retry for managers and invokes resetAgent(id, 'restart'); hidden for non-managers", async () => {
  const resetCalls: Array<{ agentId: string; mode: string }> = [];
  const hold: DeliveryHoldActivityDiagnostic = {
    reason: "provider_limit",
    detail: "quota_exhausted",
    untilMs: Date.now() + 3_600_000,
    since: Date.now() - 1_000,
  };
  seedAgent({ deliveryHold: hold, resetCalls });

  const agent = useAgentStore.getState().agents[0]!;
  mount(<AgentStatusBadge agentId={AGENT} showDetail credentialAgent={agent} canRestart />);

  const retryBtn = screen.getByTestId("agent-status-retry");
  fireEvent.click(retryBtn);
  await waitFor(() => assert.equal(resetCalls.length, 1));
  assert.deepEqual(resetCalls[0], { agentId: AGENT, mode: "restart" });

  // Non-manager (canRestart=false) must NOT see Retry.
  cleanup();
  mount(<AgentStatusBadge agentId={AGENT} showDetail credentialAgent={agent} canRestart={false} />);
  assert.ok(screen.queryByTestId("agent-status-retry") === null);
});

test("deliveryHold transient_rate_limit does NOT show Retry (automatic short backoff)", () => {
  const resetCalls: Array<{ agentId: string; mode: string }> = [];
  const hold: DeliveryHoldActivityDiagnostic = {
    reason: "provider_limit",
    detail: "transient_rate_limit",
    untilMs: Date.now() + 5_000,
    since: Date.now() - 500,
  };
  seedAgent({ deliveryHold: hold, resetCalls });
  const agent = useAgentStore.getState().agents[0]!;
  mount(<AgentStatusBadge agentId={AGENT} showDetail credentialAgent={agent} canRestart />);
  assert.ok(screen.queryByTestId("agent-status-retry") === null);
});

test("readiness quota_exhausted shows Retry for managers and calls resetAgent(id, 'restart'); rate_limited hides Retry", async () => {
  const resetCalls: Array<{ agentId: string; mode: string }> = [];
  const quotaReadiness: Readiness = {
    state: "waiting",
    primary: {
      resource: { kind: "login", key: "shared:antigravity" },
      code: "quota_exhausted",
      behaviour: "waiting",
      since: Date.now() - 1_000,
      until: Date.now() + 3_600_000,
    },
    scope: "computer",
    actor: "computer_owner",
    also: [],
  };
  seedAgent({ readiness: quotaReadiness, resetCalls });
  const agent = useAgentStore.getState().agents[0]!;
  mount(<AgentStatusBadge agentId={AGENT} showDetail credentialAgent={agent} canRestart />);

  fireEvent.click(screen.getByTestId("agent-status-retry"));
  await waitFor(() => assert.equal(resetCalls.length, 1));
  assert.deepEqual(resetCalls[0], { agentId: AGENT, mode: "restart" });

  // Non-manager cannot see Retry.
  cleanup();
  mount(<AgentStatusBadge agentId={AGENT} showDetail credentialAgent={agent} canRestart={false} />);
  assert.ok(screen.queryByTestId("agent-status-retry") === null);

  // rate_limited readiness does NOT show Retry.
  cleanup();
  seedAgent({
    readiness: {
      ...quotaReadiness,
      primary: { ...quotaReadiness.primary!, code: "rate_limited" },
    },
    resetCalls,
  });
  mount(<AgentStatusBadge agentId={AGENT} showDetail credentialAgent={agent} canRestart />);
  assert.ok(screen.queryByTestId("agent-status-retry") === null);
});
