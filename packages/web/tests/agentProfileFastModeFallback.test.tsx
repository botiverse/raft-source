import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AgentProfileInfo } from "../src/features/agent/AgentProfileInfo";
import { useAgentStore } from "../src/store/agentStore";
import type { Agent } from "../src/store/agentStore";
import api from "../src/api/client";
import { TestIntlProvider } from "./helpers/intl";

const FALLBACK_HINT = "Fast mode wasn't available for this session";

function makeAgent(modeKind: "fast" | "default", runtime = "claude"): Agent {
  return {
    id: "agent-fast-check",
    serverId: "server-1",
    name: "claude-check",
    displayName: "Claude Check",
    avatarUrl: null,
    description: null,
    status: "active",
    model: "claude-opus-5-5",
    runtime,
    reasoningEffort: null,
    executionMode: "local",
    envVars: null,
    runtimeConfig: {
      version: 1,
      runtime,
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

// cs87 (#customer-support:#280): an agent on Pi (Legacy SDK) shows no
// always-on notice under its Runtime row; the explanation sits behind an ⓘ
// beside the "(deprecated)" chip, opened by a tap, keyboard focus or hover.
const EXPLANATION_START = "Legacy runtime. It still works.";
const INFO_LABEL = "About this deprecated runtime";
// The visible explanation (the tooltip), not the sr-only description the ⓘ points at.
const explanation = () =>
  screen.queryByText((text, el) => text.startsWith(EXPLANATION_START) && !el?.classList.contains("sr-only"));

test("Pi (Legacy SDK): no always-shown notice; a tap on the ⓘ beside the deprecated chip shows the explanation", async () => {
  renderProfile(makeAgent("default", "pi-sdk"));

  assert.ok(screen.getByText("Pi (Legacy SDK) (deprecated)"), "the Runtime row keeps the deprecated marker");
  assert.ok(explanation() === null, "the explanation is not shown until asked for");

  const info = screen.getByRole("button", { name: INFO_LABEL });
  // Screen readers don't read a tooltip: the button carries the same text as its description.
  const description = (info.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .map((id) => (id ? document.getElementById(id)?.textContent ?? "" : ""))
    .join(" ");
  assert.ok(description.includes(EXPLANATION_START), "the ⓘ's accessible description holds the explanation");
  assert.ok(description.includes("switch to Built-in Pi"), "the whole explanation, not just its start");

  await act(async () => {
    fireEvent.pointerDown(info, { pointerType: "touch", pointerId: 1, isPrimary: true, clientX: 5, clientY: 5 });
    fireEvent.pointerUp(info, { pointerType: "touch", pointerId: 1, isPrimary: true, clientX: 5, clientY: 5 });
    fireEvent.click(info);
  });
  await waitFor(() => assert.ok(explanation(), "a tap opens the explanation"));
  assert.ok(explanation()?.textContent?.includes("switch to Built-in Pi"), "the same explanation as the old notice");
});

test("Pi (Legacy SDK): keyboard focus on the ⓘ shows the explanation", async () => {
  renderProfile(makeAgent("default", "pi-sdk"));
  const info = screen.getByRole("button", { name: INFO_LABEL });
  await act(async () => {
    fireEvent.keyDown(document.body, { key: "Tab" });
    info.focus();
    fireEvent.focus(info);
  });
  await waitFor(() => assert.ok(explanation(), "focus opens the explanation"));
});

test("a runtime that is not deprecated has no ⓘ", () => {
  renderProfile(makeAgent("default"));
  assert.ok(screen.queryByRole("button", { name: INFO_LABEL }) === null, "no ⓘ");
  assert.ok(explanation() === null, "no explanation");
});
