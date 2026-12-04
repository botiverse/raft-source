// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// An agent on a retired runtime (the server's `blockedReason: runtime_retired`)
// reads "Change runtime" on the error light in the member list, "<runtime> is no longer supported"
// in its DM's header and profile chip, and above its DM's composer the
// sentence with Change runtime for whoever may edit it. When its Computer is
// too old for the suggested replacement (it reports no Kimi Code)
// the sentence and the action lead with updating the Computer.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { TooltipProvider } from "@botiverse/raft-ui";
import { MemoryRouter } from "react-router-dom";
import { afterEach, test } from "vitest";

import { TestIntlProvider } from "./helpers/intl";
import { useAgentStore } from "../src/store/agentStore";
import { useMachineStore } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import { useAuthStore } from "../src/store/authStore";
import { AgentActivityInfo } from "../src/components/agent/channelMemberParts";
import { AgentDMStatus } from "../src/features/channel/AgentDMStatus";
import { AgentStatusBadge } from "../src/features/agent/AgentStatusBadge";
import { AgentRuntimeRetiredNotice } from "../src/components/agent/AgentRuntimeRetiredNotice";

const AGENT = "agent-old";
const MACHINE = "machine-1";
const KIMI_SENTENCE = "The old Kimi CLI is retired, so this agent can't start. Switch its runtime to Kimi Code in the agent's settings to keep using it. Its workspace and MEMORY.md are kept; the conversation starts fresh.";
const KIMI_UPDATE_FIRST = "The old Kimi CLI is retired, so this agent can't start. This Computer is too old to run Kimi Code: update the Computer first, then switch the runtime in the agent's settings. Its workspace and MEMORY.md are kept; the conversation starts fresh.";

function seed({ runtime = "kimi", creator = "user-mei", computerUpdateFirst = false, blocked = true }: {
  runtime?: string;
  creator?: string;
  computerUpdateFirst?: boolean;
  blocked?: boolean;
} = {}) {
  useServerStore.setState({ current: { id: "server-1", slug: "mei", name: "Mei's team", role: "member" } } as never);
  useAuthStore.setState({ user: { id: "user-mei" } } as never);
  useMachineStore.setState({ machines: [{ id: MACHINE, name: "Mei's PC", status: "online", runtimes: computerUpdateFirst ? ["kimi"] : ["kimi", "kimi-sdk"] }] } as never);
  useAgentStore.setState({
    agents: [{
      id: AGENT, name: "oldtimer", displayName: "Oldtimer", avatarUrl: null, description: null, status: "active", model: "",
      runtime, serverRole: "member", executionMode: "byoc", envVars: null, machineId: MACHINE, reasoningEffort: null,
      creatorType: "user", creatorId: creator,
      blockedReason: blocked ? "runtime_retired" : null,
    }],
    agentActivities: { [AGENT]: { activity: "offline", activityDetail: "", detailKind: "none" } },
  } as never);
}

afterEach(() => {
  cleanup();
  useAgentStore.setState({ agents: [], agentActivities: {} } as never);
  useMachineStore.setState({ machines: [] } as never);
});

function mount(node: ReactNode) {
  return render(<TestIntlProvider><MemoryRouter><TooltipProvider>{node}</TooltipProvider></MemoryRouter></TestIntlProvider>);
}

function lightOf(container: HTMLElement): "error" | "offline" | "other" {
  const className = container.querySelector<HTMLElement>('[class*="--status-color"]')?.className ?? "";
  if (className.includes("--presence-error")) return "error";
  if (className.includes("--presence-offline")) return "offline";
  return "other";
}

test("the member list reads Change runtime; the DM header and profile chip name the runtime on the error light", () => {
  seed();
  mount(<AgentActivityInfo agentId={AGENT} fallbackStatus="active" />);
  assert.ok(screen.queryByText("Change runtime"), "member list: the action as the short words");
  cleanup();

  // Its Computer too old for Kimi Code: the short words are the Computer's update.
  seed({ computerUpdateFirst: true });
  mount(<AgentActivityInfo agentId={AGENT} fallbackStatus="active" />);
  assert.ok(screen.queryByText("Computer update required"), "member list: update first");
  cleanup();

  seed();

  const header = mount(<AgentDMStatus agentId={AGENT} />);
  assert.equal(screen.getByTestId("agent-dm-status-runtime-retired").textContent, "Kimi CLI is no longer supported");
  assert.equal(screen.getByTestId("agent-dm-status-runtime-retired-detail").textContent, KIMI_SENTENCE);
  assert.equal(lightOf(header.container), "error");
  cleanup();

  mount(<AgentStatusBadge agentId={AGENT} showDetail onOpenModelSettings={() => {}} />);
  assert.equal(screen.getByTestId("agent-status-chip").textContent, "Kimi CLI is no longer supported");
  assert.ok(screen.queryByText(KIMI_SENTENCE), "the detailed badge says the sentence");
  assert.ok(screen.queryByTestId("agent-runtime-retired-change-runtime"), "with Change runtime");
});

test("above the DM's composer: the sentence and Change runtime for whoever may edit it; the sentence alone for anyone else", () => {
  seed();
  mount(<AgentRuntimeRetiredNotice agentId={AGENT} />);
  assert.ok(screen.queryByText(KIMI_SENTENCE));
  assert.equal(screen.getByTestId("agent-runtime-retired-change-runtime").textContent, "Change runtime");
  assert.ok(screen.queryByTestId("agent-runtime-retired-open-computer") === null);
  cleanup();

  seed({ creator: "someone-else" });
  mount(<AgentRuntimeRetiredNotice agentId={AGENT} />);
  assert.ok(screen.queryByText(KIMI_SENTENCE));
  assert.ok(screen.queryByTestId("agent-runtime-retired-change-runtime") === null, "a member who may not edit it gets no button");
});

test("a Computer too old for Kimi Code: the sentence leads with updating it and the action opens the Computer", () => {
  seed({ computerUpdateFirst: true });
  mount(<AgentRuntimeRetiredNotice agentId={AGENT} />);
  assert.ok(screen.queryByText(KIMI_UPDATE_FIRST));
  assert.equal(screen.getByTestId("agent-runtime-retired-open-computer").textContent, "Open computer");
  assert.ok(screen.queryByTestId("agent-runtime-retired-change-runtime") === null);
});

test("reverse: Kimi Code (not retired) and a saved switch show no retired state or notice", () => {
  seed({ runtime: "kimi-sdk", blocked: false });
  mount(<AgentRuntimeRetiredNotice agentId={AGENT} />);
  assert.ok(screen.queryByTestId("agent-runtime-retired-notice") === null);
  cleanup();
  // The list still says runtime_retired, but the saved switch already changed the runtime.
  seed({ runtime: "kimi-sdk" });
  mount(<AgentDMStatus agentId={AGENT} />);
  assert.ok(screen.queryByTestId("agent-dm-status-runtime-retired") === null);
});
