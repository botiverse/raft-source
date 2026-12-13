// #603: a Computer whose key was revoked is its own state, not "Offline": the
// Computer page says when, why and how many agents went offline, and both
// ways back (reattach on that machine with `setup --machine`, approved by an
// owner or admin; or move the agents). The agent page's "Computer access
// revoked" chip gets the same when/why and both ways back. The server sends
// `machine.revocation` with only the names this viewer may see.
import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { cleanup, render as rtlRender, screen } from "@testing-library/react";
import { TooltipProvider } from "@botiverse/raft-ui";
import type { ComputerRevocation } from "@botiverse/raft-shared";
import { MemoryRouter } from "react-router-dom";
import { MachineDetailPanel } from "../MachineDetailPanel";
import { AgentStatusBadge } from "../../agent/AgentStatusBadge";
import { useAgentStore } from "../../../store/agentStore";
import type { Agent } from "../../../store/agentStore";
import { useMachineStore } from "../../../store/machineStore";
import type { Machine } from "../../../store/machineStore";
import { useServerStore } from "../../../store/serverStore";
import type { Server } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

const render: typeof rtlRender = (ui, options) => rtlRender(ui, { wrapper: TestIntlProvider, ...options });

const initialAgentState = useAgentStore.getState();
const initialMachineState = useMachineStore.getState();
const initialServerState = useServerStore.getState();

afterEach(() => {
  cleanup();
  useAgentStore.setState(initialAgentState, true);
  useMachineStore.setState(initialMachineState, true);
  useServerStore.setState(initialServerState, true);
});

const server: Server = {
  id: "server-1",
  name: "Acme",
  avatarUrl: null,
  slug: "acme",
  ownerId: "user-1",
  onboardingAgentId: null,
  hideHumansFromMembers: false,
  plan: "free",
  planDowngradedAt: null,
  role: "owner",
  createdAt: "2026-10-19T00:00:00.000Z",
};

const LEFT: ComputerRevocation = { at: "2026-11-20T10:32:00.000Z", via: "member_left", byUserName: null, subjectUserName: "Jonathan", departureReason: "left" };

function machine(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "m1",
    name: "Build Box",
    description: null,
    status: "offline",
    statusVersion: 1,
    apiKeyPrefix: null,
    runtimes: [],
    hostname: "build-box",
    os: "linux x64",
    daemonVersion: "1.0.0",
    lastHeartbeat: null,
    createdAt: "2026-10-19T00:00:00.000Z",
    isComputer: false,
    ...overrides,
  };
}

function agentOn(id: string, machineId: string): Agent {
  return {
    id, name: id, displayName: id, avatarUrl: null, description: null, status: "inactive", model: "", runtime: "claude",
    serverRole: "member", executionMode: "byoc", envVars: null, machineId, reasoningEffort: null, blockedReason: "computer_access_revoked",
  } as never;
}

function seed(target: Machine, agents: Agent[] = [], role: Server["role"] = "owner") {
  useServerStore.setState({ current: { ...server, role }, members: [] });
  useAgentStore.setState({ agents });
  useMachineStore.setState({
    machines: [target],
    loading: false,
    loadStatus: "loaded",
    loadError: false,
    computerOperationProgress: {},
    loadMachines: async () => {},
  });
}

function renderPage(target: Machine, agents: Agent[] = [], role: Server["role"] = "owner") {
  seed(target, agents, role);
  return render(
    <MemoryRouter initialEntries={[`/s/acme/computers/${target.id}`]}>
      <MachineDetailPanel machine={target} hideHeader deploymentEnv="production" />
    </MemoryRouter>,
  );
}

test("Computer page: a revoked Computer says when, who and why, how many agents went offline, and both ways back", () => {
  renderPage(machine({ revocation: LEFT }), [agentOn("a1", "m1"), agentOn("a2", "m1")]);
  const banner = screen.getByTestId("computer-revoked-banner");
  assert.match(banner.textContent ?? "", /Removed from server on Nov 20, 2026/);
  assert.match(banner.textContent ?? "", /Jonathan left the server, so this Computer was removed from it\./);
  assert.match(banner.textContent ?? "", /2 agents on it are offline\./);
  assert.equal(screen.getByTestId("machine-connection-status").textContent, "Removed from server", "not Offline");
  const recovery = screen.getByTestId("computer-revoked-recovery");
  assert.match(recovery.textContent ?? "", /run this command and approve the sign-in with an owner or admin account/);
  assert.match(recovery.textContent ?? "", /the person who approves is shown as the one who attached it/);
  assert.match(screen.getByTestId("computer-revoked-setup-command").textContent ?? "", /^raft-computer setup \/acme.* --machine m1$/);
  assert.match(recovery.textContent ?? "", /Or move its agents to another computer/);
  assert.ok(screen.queryByTestId("computer-migrate-block") === null, "not offered as a legacy row to migrate");
});

test("Computer page: a name the viewer may not see is not guessed; the cause still reads", () => {
  renderPage(machine({ revocation: { ...LEFT, subjectUserName: null } }), [], "member");
  const banner = screen.getByTestId("computer-revoked-banner");
  assert.match(banner.textContent ?? "", /The person who attached it left the server/);
  assert.doesNotMatch(banner.textContent ?? "", /agents? on it/, "no agent sentence without agents");
  assert.match(screen.getByTestId("computer-revoked-setup-command").textContent ?? "", /--machine m1/, "the command is shown to everyone: an owner or admin approves");
});

test("Computer page: who removed whom, and a cause it does not know, read as such", () => {
  renderPage(machine({ revocation: { ...LEFT, via: "member_removed", byUserName: "Ada", departureReason: "removed" } }));
  assert.match(screen.getByTestId("computer-revoked-banner").textContent ?? "", /Ada removed Jonathan from the server, so this Computer was removed too\./);
  cleanup();
  renderPage(machine({ revocation: { ...LEFT, via: null, subjectUserName: null, departureReason: null } }));
  assert.match(screen.getByTestId("computer-revoked-banner").textContent ?? "", /This Computer was removed from the server\./);
  cleanup();
  renderPage(machine({ revocation: { ...LEFT, via: "setup_reset", subjectUserName: null, departureReason: null } }));
  assert.match(screen.getByTestId("computer-revoked-banner").textContent ?? "", /This Computer was removed from the server when the server's setup was reset\./);
  cleanup();
  renderPage(machine({ revocation: { ...LEFT, via: "approver_session_revoked", subjectUserName: null, departureReason: null } }));
  assert.match(screen.getByTestId("computer-revoked-banner").textContent ?? "", /The sign-in that approved this Computer was signed out for security/);
});

test("Computer page: an offline legacy row or a live Computer without a revocation shows no revoked state", () => {
  renderPage(machine({ revocation: null }));
  assert.ok(screen.queryByTestId("computer-revoked") === null, "no revoked state");
  assert.equal(screen.getByTestId("machine-connection-status").textContent, "Offline");
  assert.ok(screen.queryByTestId("computer-migrate-block") !== null, "the legacy row's migrate block as before");
  cleanup();
  renderPage(machine({ isComputer: true, revocation: LEFT }));
  assert.ok(screen.queryByTestId("computer-revoked") === null, "a live Computer is never shown revoked");
});

test("agent page: the revoked chip gets when, who and why, and both ways back", () => {
  seed(machine({ revocation: LEFT }), [agentOn("a1", "m1")]);
  rtlRender(<TestIntlProvider><MemoryRouter><TooltipProvider><AgentStatusBadge agentId="a1" showDetail /></TooltipProvider></MemoryRouter></TestIntlProvider>);
  assert.match(screen.getByTestId("agent-status-chip").textContent ?? "", /Computer access revoked: reattach the computer or move the agent/);
  const note = screen.getByTestId("agent-computer-revoked-note");
  assert.match(note.textContent ?? "", /Removed from server on Nov 20, 2026/);
  assert.match(note.textContent ?? "", /Jonathan left the server, so this Computer was removed from it\./);
  assert.match(screen.getByTestId("agent-computer-revoked-reattach").textContent ?? "", /Reattach Build Box: on that machine, run raft-computer setup \/acme --machine m1 and approve the sign-in with an owner or admin account\. Whoever approves is shown as the person who attached it\./);
  assert.match(note.textContent ?? "", /Or move this agent to another computer\./);
});

test("agent page: without the server's revocation (older server) the chip stands alone; the compact badge never adds it", () => {
  seed(machine({ revocation: null }), [agentOn("a1", "m1")]);
  rtlRender(<TestIntlProvider><MemoryRouter><TooltipProvider><AgentStatusBadge agentId="a1" showDetail /></TooltipProvider></MemoryRouter></TestIntlProvider>);
  assert.ok(screen.queryByTestId("agent-status-chip") !== null, "the chip");
  assert.ok(screen.queryByTestId("agent-computer-revoked-note") === null, "no note");
  cleanup();
  seed(machine({ revocation: LEFT }), [agentOn("a1", "m1")]);
  rtlRender(<TestIntlProvider><MemoryRouter><TooltipProvider><AgentStatusBadge agentId="a1" showDetail={false} /></TooltipProvider></MemoryRouter></TestIntlProvider>);
  assert.ok(screen.queryByTestId("agent-computer-revoked-note") === null, "no note on the compact badge");
});
