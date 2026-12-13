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

test("readiness verification_required: the row is the chip and Retry; the verification link is on the line below, in the sentence (#triage:01ad51b6)", () => {
  const resetCalls: Array<{ agentId: string; mode: string }> = [];
  seedAgent({
    readiness: {
      state: "blocked",
      primary: {
        resource: { kind: "login", key: "shared:claude" },
        code: "verification_required",
        behaviour: "blocked",
        since: Date.now() - 1_000,
      },
      scope: "computer",
      actor: "computer_owner",
      also: [],
    },
    resetCalls,
  });
  const agent = useAgentStore.getState().agents[0]!;
  mount(<AgentStatusBadge agentId={AGENT} showDetail credentialAgent={agent} canRestart />);
  const row = screen.getByTestId("agent-status-row");
  const link = screen.getByTestId("agent-readiness-link");
  assert.ok(row.contains(screen.getByTestId("agent-status-retry")), "Retry is the row's action");
  assert.ok(!row.contains(link), "the verification link is not in the status row");
  assert.ok(screen.getByTestId("agent-readiness-detail").contains(link), "the link ends the sentence below the row");
});

test("while the restart runs, Retry is busy and a second click does not restart again", async () => {
  const resetCalls: Array<{ agentId: string; mode: string }> = [];
  seedAgent({
    deliveryHold: { reason: "provider_limit", detail: "quota_exhausted", untilMs: Date.now() + 3_600_000, since: Date.now() - 1_000 },
    resetCalls,
  });
  let finish: () => void = () => {};
  useAgentStore.setState({
    resetAgent: (agentId: string, mode: string) => {
      resetCalls.push({ agentId, mode });
      return new Promise<void>((resolve) => { finish = resolve; });
    },
  } as never);
  const agent = useAgentStore.getState().agents[0]!;
  mount(<AgentStatusBadge agentId={AGENT} showDetail credentialAgent={agent} canRestart />);
  fireEvent.click(screen.getByTestId("agent-status-retry"));
  await waitFor(() => assert.equal(screen.getByTestId("agent-status-retry").getAttribute("aria-disabled"), "true"));
  fireEvent.click(screen.getByTestId("agent-status-retry"));
  assert.equal(resetCalls.length, 1);
  finish();
  await waitFor(() => assert.ok(screen.getByTestId("agent-status-retry").getAttribute("aria-disabled") !== "true", "Retry is ready again"));
});

test("a quota hold on a live session whose model the runtime no longer offers: Retry wins the row; the advisory is the next line with its own Change model (#triage:01ad51b6)", () => {
  const hold: DeliveryHoldActivityDiagnostic = {
    reason: "provider_limit",
    detail: "quota_exhausted",
    untilMs: Date.now() + 3_600_000,
    since: Date.now() - 1_000,
  };
  const advisory: Readiness = {
    state: "advisory",
    primary: {
      resource: { kind: "model", key: "shared:antigravity", model: "gemini-4-neon" },
      code: "model_unavailable",
      behaviour: "advisory",
      since: 1_000,
      params: { model: "gemini-4-neon" },
    },
    scope: "agent",
    actor: "agent_owner",
    actorName: "Agnes",
    also: [],
  };
  seedAgent({ deliveryHold: hold, readiness: advisory, resetCalls: [] });
  const agent = useAgentStore.getState().agents[0]!;
  mount(<AgentStatusBadge agentId={AGENT} showDetail credentialAgent={agent} canRestart onOpenModelSettings={() => {}} />);

  const row = screen.getByTestId("agent-status-row");
  assert.ok(row.contains(screen.getByTestId("agent-status-retry")), "Retry releases the hold: it is the row's action");
  assert.ok(screen.queryByTestId("agent-status-change-model") === null, "one action in the row");
  // The advisory is its own line, with its own Change model right after the sentence.
  const advisoryChangeModel = screen.getByRole("button", { name: "Change model" });
  assert.equal(advisoryChangeModel.getAttribute("data-testid"), "agent-advisory-change-model");
  assert.ok(!row.contains(advisoryChangeModel), "not in the status row");
  assert.ok(advisoryChangeModel.previousElementSibling === screen.getByTestId("agent-readiness-advisory"), "right after the advisory sentence");
});
