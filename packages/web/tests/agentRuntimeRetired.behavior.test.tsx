// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// An agent on a retired runtime (the server's `blockedReason: runtime_retired`)
// reads "Change runtime" on the error light in the member list (plain text,
// why on hover: nothing there changes the runtime), "<runtime> is no longer
// supported" in its DM's header and profile chip, and above its DM's composer the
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
import { AgentActivityInfo, AgentActivityStatus, AgentActivityStatusDetail } from "../src/components/agent/channelMemberParts";
import ProfilePreviewCardContent from "../src/components/message/ProfilePreviewCardContent";
import { AgentDMStatus } from "../src/features/channel/AgentDMStatus";
import { AgentStatusBadge } from "../src/features/agent/AgentStatusBadge";
import { AgentRuntimeRetiredNotice } from "../src/components/agent/AgentRuntimeRetiredNotice";

const AGENT = "agent-old";
const MACHINE = "machine-1";
const KIMI_SENTENCE = "The old Kimi CLI is retired, so this agent can't start. Switch its runtime to Kimi Code in the agent's settings to keep using it. It keeps its memory and files, but not the conversation in progress.";
const KIMI_UPDATE_FIRST = "The old Kimi CLI is retired, so this agent can't start. Update this Computer, then switch the runtime to Kimi Code in the agent's settings. It keeps its memory and files, but not the conversation in progress.";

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

test("the member list reads Change runtime as plain text; the DM header and profile chip name the runtime on the error light", () => {
  seed();
  const row = mount(<AgentActivityInfo agentId={AGENT} fallbackStatus="active" />);
  // #710 group E: the next step, as in every status place (status.md), but plain text, not link-like; why on hover.
  assert.equal(screen.getByTestId("member-row-runtime-retired").textContent, "Change runtime");
  assert.ok(row.container.querySelector("button, a, [data-slot='text-link']") === null, "member list: nothing that looks pressable");
  assert.ok(screen.queryByText(KIMI_SENTENCE), "member list: why, for a screen reader");
  cleanup();
  seed();
  mount(<AgentActivityStatus agentId={AGENT} fallbackStatus="active" />);
  assert.equal(screen.getByTestId("member-row-runtime-retired").textContent, "Change runtime");
  cleanup();
  seed();
  mount(<AgentActivityStatusDetail agentId={AGENT} fallbackStatus="active" />);
  assert.ok(screen.queryByTestId("member-row-sign-in-detail") === null, "member list detail slot: nothing more");
  cleanup();

  // Its Computer too old for Kimi Code: the short words are the Computer's update.
  seed({ computerUpdateFirst: true });
  mount(<AgentActivityInfo agentId={AGENT} fallbackStatus="active" />);
  assert.equal(screen.getByTestId("member-row-runtime-retired").textContent, "Computer update required");
  assert.ok(screen.queryByText(KIMI_UPDATE_FIRST), "member list: why, update first");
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

test("Computer offline in the DM header and the profile card is a strong TextLink, not muted like the words beside it", () => {
  seed({ blocked: false });
  useMachineStore.setState({ machines: [{ id: MACHINE, name: "Mei's PC", status: "offline", runtimes: ["kimi-sdk"] }] } as never);
  useAgentStore.setState({ trajectoryLogs: { [AGENT]: [] }, loadTrajectoryLog: async () => {} } as never);
  const isStrongLink = (el: HTMLElement) => el.tagName === "BUTTON"
    && el.getAttribute("data-slot") === "text-link"
    && el.className.split(" ").includes("text-foreground")
    && !el.className.split(" ").includes("text-foreground-muted");
  mount(<AgentDMStatus agentId={AGENT} />);
  const header = screen.getByTestId("agent-dm-status-computer-offline");
  assert.equal(header.textContent, "Computer offline");
  assert.ok(isStrongLink(header), "DM header: a strong TextLink");
  cleanup();
  mount(<ProfilePreviewCardContent mentionType="agent" mentionId={AGENT} />);
  const card = screen.getByTestId("mention-card-computer-offline");
  assert.equal(card.textContent, "Computer offline");
  assert.ok(isStrongLink(card), "profile card: a strong TextLink");
});
