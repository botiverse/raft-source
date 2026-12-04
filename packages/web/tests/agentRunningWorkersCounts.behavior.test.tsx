// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// Wherever the light is yellow because of Worker work, every place that says
// "working" or counts working agents counts it (Kirby): the sidebar row says
// "Working" (the sentence on hover), the workspace summary counts it and its
// "Working now" list says "Working through 2 Workers". A channel's "working
// here" line does not (a Worker's channel is not known). An agent held from
// delivering, or working itself, is not counted twice or through its Workers.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { TooltipProvider } from "@botiverse/raft-ui";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, test } from "vitest";

import { TestIntlProvider } from "./helpers/intl";
import { useAgentStore } from "../src/store/agentStore";
import type { Agent } from "../src/store/agentStore";
import { useServerStore } from "../src/store/serverStore";
import { useAppearanceStore } from "../src/store/appearanceStore";
import { useLiveAgentActivityStore } from "../src/store/liveAgentActivityStore";
import { WorkingNowSummary } from "../src/components/layout/WorkingNowSummary";
import { useChannelWorkingAgents } from "../src/components/message/useChannelWorkingAgents";
import { WORKING_ID_SEPARATOR } from "../src/features/channel/chatPanelHelpers";
import { SidebarAgentMeta } from "../src/features/sidebar/rows/SidebarAgentMeta";

const SELF = "agent-self"; // working itself (and with a Worker)
const WORKERS = "agent-workers"; // online, two Workers working
const HELD = "agent-held"; // online with a Worker, but its deliveries are held
const PEER = "agent-peer"; // another server's agent met in a joint channel, with Workers working
const OWN = "agent-own"; // this server's agent by its serverId, with Workers working

const agent = (id: string, name: string): Agent => ({ id, name, displayName: name, status: "active", runtime: "claude", deletedAt: null } as never);

function setActivity(agentId: string, activity: string, runningWorkers?: number, deliveryHold?: unknown) {
  useAgentStore.getState().updateActivity(agentId, activity as never, { deliveryHold: deliveryHold as never, runningWorkers });
}

beforeEach(() => {
  useServerStore.setState({ current: { id: "server-1", slug: "mei", name: "Mei's team", role: "member" } } as never);
  useAppearanceStore.setState({ showLiveAgentActivityBar: true });
  const agents = [agent(SELF, "Niko"), agent(WORKERS, "Kirby"), agent(HELD, "Sage")];
  useAgentStore.setState({ agents, agentActivities: {} } as never);
  setActivity(SELF, "working", 1);
  setActivity(WORKERS, "online", 2);
  setActivity(HELD, "online", 1, { reason: "provider_limit", detail: "quota_exhausted", since: 1 });
  useLiveAgentActivityStore.getState().clear();
  useLiveAgentActivityStore.getState().recordStatusActivity({ agentId: SELF, activity: "working", detail: "Reading files", timestamp: Date.now() }, agents);
});

afterEach(() => {
  cleanup();
  useLiveAgentActivityStore.getState().clear();
  useAgentStore.setState({ agents: [], agentActivities: {} } as never);
});

const mount = (node: React.ReactNode) => render(
  <TestIntlProvider><MemoryRouter><TooltipProvider>{node}</TooltipProvider></MemoryRouter></TestIntlProvider>,
);

test("the workspace summary counts the agent working through its Workers; Working now says so, once per agent", async () => {
  mount(<WorkingNowSummary variant="full" />);
  const trigger = screen.getByTestId("working-now-summary");
  assert.equal(trigger.textContent?.includes("2 agents working"), true, `summary: ${trigger.textContent}`);
  await act(async () => {
    fireEvent.click(trigger);
  });
  const list = screen.getByTestId("working-now-list");
  const rows = Array.from(list.querySelectorAll("li")).map((row) => row.textContent ?? "");
  assert.deepEqual(rows, ["NikoReading files", "KirbyWorking through 2 Workers"], "its own line first; the Worker-busy agent after it; the held one not at all");
  // raft-ui caps the popover at the room it has and clips past it: the popover is a flex column, the title doesn't
  // shrink and the list's scroller does, so a long list scrolls inside the window instead of being cut (#triage:#644).
  assert.ok(list.classList.contains("flex") && list.classList.contains("flex-col"), "the popover is a flex column");
  const scroller = list.querySelector<HTMLElement>("[data-slot=scroll-area]");
  assert.ok(scroller?.classList.contains("min-h-0"), "the list's scroller may shrink below its content");
  assert.ok(scroller.parentElement?.classList.contains("min-h-0"), "and so may the column around it");
});

test("the summary shows with only a Worker-busy agent (no live rows)", () => {
  useLiveAgentActivityStore.getState().clear();
  mount(<WorkingNowSummary variant="count" />);
  assert.equal(screen.getByTestId("working-now-summary").textContent, "1");
});

test("Working now lists only this server's Worker-busy agents: a joint channel's peer from another server is left out (cs26)", async () => {
  const agents = [
    ...useAgentStore.getState().agents,
    { ...agent(PEER, "Remy"), serverId: "server-2" },
    { ...agent(OWN, "Ona"), serverId: "server-1" },
  ];
  useAgentStore.setState({ agents } as never);
  setActivity(PEER, "online", 3);
  setActivity(OWN, "online", 2);
  mount(<WorkingNowSummary variant="full" />);
  const trigger = screen.getByTestId("working-now-summary");
  assert.equal(trigger.textContent?.includes("3 agents working"), true, `summary: ${trigger.textContent}`);
  await act(async () => {
    fireEvent.click(trigger);
  });
  const rows = Array.from(screen.getByTestId("working-now-list").querySelectorAll("li")).map((row) => row.textContent ?? "");
  assert.deepEqual(rows, ["NikoReading files", "KirbyWorking through 2 Workers", "OnaWorking through 2 Workers"], "the peer (server-2) is not listed");
});

test("a channel's \"working here\" never counts Workers: it reads the live rows alone", () => {
  const { result } = renderHook(() => useChannelWorkingAgents([SELF, WORKERS, HELD].join(WORKING_ID_SEPARATOR)));
  assert.deepEqual(result.current.map((item) => item.agentId), [SELF]);
});

test("sidebar: an agent working through its Workers says Working, the sentence on hover", () => {
  mount(<SidebarAgentMeta agentId={WORKERS} runtime="claude" />);
  const meta = screen.getByTestId("sidebar-agent-live-meta");
  assert.equal(meta.textContent, "Working…");
  assert.equal(meta.getAttribute("title"), "Working through 2 Workers");
  assert.equal(screen.queryByTestId("sidebar-agent-runtime") === null, true);
});

test("sidebar: held deliveries or an external agent keep the runtime (as the light does)", () => {
  mount(
    <>
      <SidebarAgentMeta agentId={HELD} runtime="claude" />
      <SidebarAgentMeta agentId={WORKERS} runtime="claude" external />
    </>,
  );
  assert.equal(screen.queryByTestId("sidebar-agent-live-meta") === null, true);
  assert.equal(screen.getAllByTestId("sidebar-agent-runtime").length, 2);
});
