import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { SkillInfo } from "@botiverse/raft-shared";
import api from "../src/api/client";
import AgentSkills from "../src/components/agent/AgentSkills";
import { en } from "../src/i18n/messages/en";
import { renderWithIntl } from "./helpers/intl";

// The agent's Skills section draws the Computer's built-in list (skills the
// runtime ships, read through OAR) as its own group before Global and
// Workspace; a server or Computer that sends none draws the two groups as before.

const skill = (name: string, sourcePath?: string): SkillInfo => ({
  name,
  displayName: name,
  description: `${name} skill`,
  userInvocable: true,
  ...(sourcePath ? { sourcePath } : {}),
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function groupLabels(): string[] {
  return [en["agent.skills.builtin"], en["agent.skills.global"], en["agent.skills.workspace"]]
    .filter((label) => screen.queryByText(label) !== null);
}

test("a built-in list is drawn first, without a folder line for skills that have none", async () => {
  vi.spyOn(api, "get").mockImplementation(async () => ({
    data: {
      global: [skill("review", "~/.claude/skills")],
      workspace: [skill("deploy", "~/agent/.claude/skills")],
      builtin: [skill("simplify")],
      state: "ok",
    },
  }) as never);
  renderWithIntl(<AgentSkills agentId="agent-1" hasComputer embedded />);
  await waitFor(() => assert.ok(screen.queryByText("simplify")));
  assert.deepEqual(groupLabels(), [en["agent.skills.builtin"], en["agent.skills.global"], en["agent.skills.workspace"]]);
  // Drawn in this order on the page.
  const labels = screen.getAllByText(/^(Built-in|Global|Workspace)$/).map((node) => node.textContent);
  assert.deepEqual(labels, ["Built-in", "Global", "Workspace"]);
  assert.ok(screen.queryByText("unknown") === null, "no placeholder folder line for built-in skills");
  assert.ok(screen.queryByText("~/.claude/skills") !== null, "other groups keep their folder line");
});

test("an older server (no builtin) or a malformed one draws Global and Workspace only", async () => {
  vi.spyOn(api, "get").mockImplementation(async () => ({
    data: { global: [skill("review", "~/.claude/skills")], workspace: [], builtin: "nope" },
  }) as never);
  renderWithIntl(<AgentSkills agentId="agent-1" hasComputer embedded />);
  await waitFor(() => assert.ok(screen.queryByText("review")));
  assert.deepEqual(groupLabels(), [en["agent.skills.global"]]);
});

// An agent with no Computer (machineId null: an external runtime, e.g. an
// assistant reached through an outside runtime) has no skills Raft can read;
// the server would only refuse with 409 machine_offline.
test("an external agent without a Computer shows a calm note and asks the server nothing", async () => {
  const get = vi.spyOn(api, "get").mockImplementation(async () => ({ data: { global: [], workspace: [] } }) as never);
  renderWithIntl(<AgentSkills agentId="agent-1" hasComputer={false} external embedded />);
  await waitFor(() => assert.ok(screen.queryByTestId("agent-skills-no-computer")));
  assert.equal(screen.getByTestId("agent-skills-no-computer").textContent, en["agent.skills.noComputer"]);
  assert.ok(screen.queryByTestId("agent-skills-error") === null, "no failure message");
  assert.ok(screen.queryByText(en["agent.skills.retry"]) === null, "no Retry");
  assert.equal(get.mock.calls.length, 0);
});

function refusal(status: number, code: string) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, data: { error: "English diagnostics", code } },
  });
}

// A Raft agent released from its Computer (unbound: machineId cleared) is
// moved to one to have skills at all.
test("a Raft agent with no Computer assigned is told to move it to one, and nothing is asked", async () => {
  const get = vi.spyOn(api, "get").mockImplementation(async () => ({ data: { global: [], workspace: [] } }) as never);
  renderWithIntl(<AgentSkills agentId="agent-1" hasComputer={false} embedded />);
  await waitFor(() => assert.ok(screen.queryByTestId("agent-skills-no-computer")));
  assert.equal(screen.getByTestId("agent-skills-no-computer").textContent, en["agent.skills.noComputerAssigned"]);
  assert.ok(screen.queryByTestId("agent-skills-error") === null, "no failure message");
  assert.equal(get.mock.calls.length, 0);
});

test("a Computer that is offline (409 machine_offline) says so, with Retry", async () => {
  const get = vi.spyOn(api, "get").mockRejectedValue(refusal(409, "machine_offline"));
  renderWithIntl(<AgentSkills agentId="agent-1" hasComputer embedded />);
  await waitFor(() => assert.ok(screen.queryByTestId("agent-skills-error")));
  assert.equal(screen.getByTestId("agent-skills-error").textContent, en["agent.skills.computerOffline"]);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en["agent.skills.retry"] }));
  });
  await waitFor(() => assert.equal(get.mock.calls.length, 2));
});

test("a replica that cannot reach the Computer (503 machine_affinity_unavailable) stays generic", async () => {
  vi.spyOn(api, "get").mockRejectedValue(refusal(503, "machine_affinity_unavailable"));
  renderWithIntl(<AgentSkills agentId="agent-1" hasComputer embedded />);
  await waitFor(() => assert.ok(screen.queryByTestId("agent-skills-error")));
  assert.equal(screen.getByTestId("agent-skills-error").textContent, en["agent.skills.loadFailed"]);
});

test("any other failure keeps the generic message", async () => {
  vi.spyOn(api, "get").mockRejectedValue(refusal(500, "internal_error"));
  renderWithIntl(<AgentSkills agentId="agent-1" hasComputer embedded />);
  await waitFor(() => assert.ok(screen.queryByTestId("agent-skills-error")));
  assert.equal(screen.getByTestId("agent-skills-error").textContent, en["agent.skills.loadFailed"]);
  assert.ok(screen.getByRole("button", { name: en["agent.skills.retry"] }));
});
