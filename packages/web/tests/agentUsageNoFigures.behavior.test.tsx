import "./helpers/domSetup";
import "./helpers/installResizeObserver";

import assert from "node:assert/strict";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import api from "../src/api/client";
import { AgentUsageNoFigures } from "../src/features/agent/AgentUsageSections";
import type { UsageUnreportedReason } from "../src/features/agent/agentUsage";
import { MembersPage } from "../src/features/members/MembersPage";
import { resetMembersViewPreferencesForTests, writeMembersTab } from "../src/features/members/membersViewPreference";
import { useAgentStore } from "../src/store/agentStore";
import type { Agent } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useMachineStore } from "../src/store/machineStore";
import { useProfileStore } from "../src/store/profileStore";
import { useServerStore } from "../src/store/serverStore";
import { AGENT_USAGE_FIXTURE_AGENTS, agentUsageFixtureResponse } from "../visual-testing/agent-usage/agentUsageFixture";
import { stubPhoneWidth } from "./helpers/desktopWidth";
import { renderWithIntl } from "./helpers/intl";

// The Usage tab with no usage reported: "Update Raft Computer" and the way to
// the Computer only when updating it helps (too old, or an older server that
// doesn't say); an agent that hasn't run yet, or runs on no Computer, gets its
// own line and no button, even when it has a Computer.

const AGENT = "agent-1";

afterEach(() => {
  cleanup();
  useAgentStore.setState({ agents: [] });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function show(reason: UsageUnreportedReason) {
  useAgentStore.setState({ agents: [{ id: AGENT, machineId: "machine-1" }] as never });
  renderWithIntl(
    <MemoryRouter>
      <AgentUsageNoFigures summary={{ kind: "unsupported", reason }} agentId={AGENT} range={7} />
    </MemoryRouter>,
  );
}

for (const reason of ["computer_too_old", "unknown"] as const) {
  test(`${reason}: Update Raft Computer, with Open computer`, () => {
    show(reason);
    assert.equal(screen.getByTestId("agent-usage-unsupported").textContent?.includes("Update Raft Computer to see usage."), true);
    assert.ok(screen.getByRole("button", { name: "Open computer" }));
  });
}

const WITHOUT_BUTTON = [
  ["not_run", "agent-usage-not-run", "No usage yet. It shows after this agent's next turn."],
  ["no_computer", "agent-usage-no-computer", "No usage to show for this agent."],
  ["runtime_no_usage", "agent-usage-runtime-no-usage", "No usage to show for this agent."],
] as const;

for (const [reason, testId, line] of WITHOUT_BUTTON) {
  test(`${reason}: its own line and no button`, () => {
    show(reason);
    assert.equal(screen.getByTestId(testId).textContent, line);
    assert.ok(screen.queryByTestId("agent-usage-unsupported") === null, "not the Update state");
    assert.ok(screen.queryByRole("button") === null, "no Open computer button");
  });
}

test("Members' usage filter is a TagFilter: a tag per pick, the trigger naming every pick with the list mark", async () => {
  const { MembersAgentUsageFilter } = await import("../src/features/members/MembersAgentUsageFilter");
  const { usageFilterOptions } = await import("../src/features/members/membersAgentUsageFilterModel");
  const agents = [
    { id: "a1", name: "kirby", displayName: "Kirby", runtime: "claude", model: null },
    { id: "a2", name: "tenny", displayName: "Tenny", runtime: "claude", model: null },
  ] as never;
  renderWithIntl(<MembersAgentUsageFilter options={usageFilterOptions(agents)} value={["agent:a2", "agent:a1", "agent:gone"]} onChange={() => {}} />);
  // A pick no longer offered (an agent gone) is left out.
  assert.equal(screen.getByTestId("members-usage-filter-trigger").getAttribute("aria-label"), "Agents: Tenny, Kirby");
  assert.ok(screen.getByRole("button", { name: "Remove Tenny" }));
});

// Members › Agents › Usage on a phone (#proj-o11y:#63, the phone app's
// layout): the Agents tab offers Details / Usage above the list (the desktop
// keeps it in its toolbar), and Usage lists the agents most tokens first, each
// row with its tokens, a share bar and its change (or why it has no usage),
// sorted from a menu, not from column headings. The real page on the
// visual fixture (agentUsageFixture.ts), as the screenshots draw it.

const SERVER_ID = "usage-phone-server";
const OLD = "usage-agent-old";
const AGENTS: [string, string][] = [
  [AGENT_USAGE_FIXTURE_AGENTS.mixed, "Remy"],
  [AGENT_USAGE_FIXTURE_AGENTS.codex, "Lagoon"],
  [AGENT_USAGE_FIXTURE_AGENTS.claude, "Tenny"],
  [OLD, "Archer"],
];

function agent([id, name]: [string, string]): Agent {
  return {
    id, name: name.toLowerCase(), displayName: name, avatarUrl: null, description: null, status: "active",
    model: "opus", runtime: "claude", serverRole: "member", reasoningEffort: null, executionMode: "byoc",
    envVars: null, machineId: null, creatorType: "user", creatorId: "owner-1",
    creator: { type: "human", id: "owner-1", name: "owner", displayName: "Owner", avatarUrl: null },
    createdAgents: [], deletedAt: null, createdAt: "2026-01-01T00:00:00.000Z",
  } as Agent;
}

describe("Members › Agents › Usage on a phone", () => {
  let restoreWidth: () => void = () => {};

  beforeEach(() => {
    restoreWidth = stubPhoneWidth();
    useServerStore.setState({
      current: { id: SERVER_ID, name: "Usage", slug: "usage", role: "owner" } as never,
      members: [{ userId: "owner-1", email: null, name: "owner", displayName: "Owner", description: null, avatarUrl: null, role: "owner", joinedAt: "2026-01-01T00:00:00.000Z" }] as never,
      membersLoadError: false,
    } as never);
    useAgentStore.setState({ agents: AGENTS.map(agent), agentActivities: {}, loading: false } as never);
    useMachineStore.setState({ machines: [], loading: false } as never);
    useAuthStore.setState({ user: { id: "owner-1" } } as never);
    const asOf = `${new Date().toISOString().slice(0, 10)}T11:00:00.000Z`;
    const ids = Object.values(AGENT_USAGE_FIXTURE_AGENTS).join(",");
    vi.spyOn(api, "get").mockImplementation((async (url: string, config?: { params?: { from: string; to: string } }) => {
      if (url.endsWith("/agent-usage") && config?.params) {
        const base = agentUsageFixtureResponse({ ...config.params, agents: ids }, asOf);
        // Archer: listed, answered for, never reported (its Computer sends nothing yet).
        return { data: { ...base, visible_agents: 4, agents: [...base.agents, { agent_id: OLD, since: null, usage_reported: false }] } };
      }
      throw new Error(`no fixture for ${url}`);
    }) as typeof api.get);
    vi.spyOn(api, "post").mockImplementation((async (url: string) => {
      if (url === "/feature-flags/evaluate") return { data: { evaluations: [] } };
      throw new Error(`no fixture for ${url}`);
    }) as typeof api.post);
    writeMembersTab(SERVER_ID, "agents");
  });

  afterEach(() => {
    cleanup();
    restoreWidth();
    vi.restoreAllMocks();
    resetMembersViewPreferencesForTests();
    localStorage.clear();
  });

  function rowNames(): string[] {
    return screen.getAllByTestId(/^members-usage-row-/).map((row) => within(row).getByTestId("member-entry-name").textContent ?? "");
  }

  async function openUsage() {
    renderWithIntl(<MemoryRouter><MembersPage /></MemoryRouter>);
    assert.equal(screen.getByTestId("members-page").dataset.layout, "phone");
    // The switch sits over the list, not folded into the toolbar's ⋯.
    const viewSwitch = screen.getByTestId("members-view-switch");
    assert.equal(screen.getByTestId("members-body").contains(viewSwitch), true);
    fireEvent.click(screen.getByTestId("members-view-usage"));
    await waitFor(() => assert.equal(screen.getAllByTestId(/^members-usage-row-/).length, 4));
  }

  test("a phone's Agents tab offers Usage: the summary card with the period, then the agents, most tokens first", async () => {
    await openUsage();
    assert.equal(screen.getByTestId("members-usage-view").dataset.layout, "phone");
    const summary = screen.getByTestId("members-usage-summary");
    assert.ok(within(summary).getByTestId("members-usage-total").textContent);
    assert.ok(within(summary).getByTestId("members-usage-change"));
    assert.ok(within(summary).getByTestId("members-usage-period"), "the period is in the card");
    assert.ok(within(summary).getByRole("radiogroup", { name: "Tokens per day" }), "the daily bars");
    // The Select says the period, so the heading doesn't; each kind's tokens are in the legend, not a cut-off line over the bars.
    assert.equal(within(summary).getByTestId("members-usage-summary-heading").textContent, "4 agents you can see");
    assert.ok(within(summary).queryByTestId("agent-usage-readout") === null, "no readout line");
    assert.equal(within(summary).getAllByTestId("agent-usage-legend-tokens").length, 3);
    assert.deepEqual(rowNames(), ["Tenny", "Remy", "Lagoon", "Archer"]);
    // No column headings to sort by: the sort is a menu.
    assert.ok(screen.queryByTestId("members-usage-headings") === null, "no usage headings");
    assert.equal(screen.queryAllByRole("columnheader").length, 0);
    // A row with usage: its tokens, a share bar and its change; one without says why.
    const tenny = screen.getByTestId(`members-usage-row-${AGENT_USAGE_FIXTURE_AGENTS.claude}`);
    assert.match(within(tenny).getByTestId("members-usage-tokens").textContent ?? "", /\d/);
    assert.ok(within(tenny).getByTestId("members-usage-share-bar").querySelector("[data-share]"));
    assert.ok(within(tenny).getByTestId("members-usage-change-cell"));
    const archer = screen.getByTestId(`members-usage-row-${OLD}`);
    assert.equal(within(archer).getByTestId("members-usage-no-usage").textContent, "No usage yet");
  });

  /** Opens the sort menu and picks an item, which closes it (a menu's radio item). */
  async function pickSort(testId: string) {
    assert.ok(screen.queryByTestId("members-usage-sort-menu") === null, "the menu starts closed");
    fireEvent.click(screen.getByTestId("members-usage-sort"));
    fireEvent.click(within(await screen.findByTestId("members-usage-sort-menu")).getByTestId(testId));
    await waitFor(() => assert.ok(screen.queryByTestId("members-usage-sort-menu") === null, "the pick closed the menu"));
  }

  test("the sort menu offers the app's keys and reorders the rows: Name A to Z, then Tokens lowest first", async () => {
    await openUsage();
    assert.equal(screen.getByTestId("members-usage-sort").getAttribute("aria-label"), "Sort: Tokens, Highest first");
    fireEvent.click(screen.getByTestId("members-usage-sort"));
    const menu = await screen.findByTestId("members-usage-sort-menu");
    // The app's choices (Lagoon): Share sorts as Tokens, so it isn't one.
    assert.deepEqual(
      within(within(menu).getByRole("group", { name: "Sort" })).getAllByRole("menuitemradio").map((item) => item.textContent),
      ["Tokens", "Per turn", "Change in tokens", "Name"],
    );
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => assert.ok(screen.queryByTestId("members-usage-sort-menu") === null, "the menu closed"));

    await pickSort("members-usage-sort-key-name");
    assert.deepEqual(rowNames(), ["Archer", "Lagoon", "Remy", "Tenny"]);
    assert.equal(screen.getByTestId("members-usage-sort").getAttribute("aria-label"), "Sort: Name, A to Z");

    await pickSort("members-usage-sort-key-tokens");
    await pickSort("members-usage-sort-order-ascending");
    // Fewest tokens first; an agent with none reported ("—") stays last either way.
    assert.deepEqual(rowNames(), ["Lagoon", "Remy", "Tenny", "Archer"]);
    assert.equal(screen.getByTestId("members-usage-sort").getAttribute("aria-label"), "Sort: Tokens, Lowest first");
  });

  test("a row opens the agent's profile at its Usage tab", async () => {
    await openUsage();
    fireEvent.click(screen.getByTestId(`members-usage-row-${AGENT_USAGE_FIXTURE_AGENTS.codex}`));
    const { profileType, profileId, defaultAgentTabIntent } = useProfileStore.getState();
    assert.deepEqual({ profileType, profileId, defaultAgentTabIntent }, { profileType: "agent", profileId: AGENT_USAGE_FIXTURE_AGENTS.codex, defaultAgentTabIntent: "usage" });
  });

  test("a member who may inspect none of the agents gets no Details / Usage switch on a phone either", () => {
    useServerStore.setState({ current: { id: SERVER_ID, name: "Usage", slug: "usage", role: "member" } as never } as never);
    useAuthStore.setState({ user: { id: "member-2" } } as never);
    renderWithIntl(<MemoryRouter><MembersPage /></MemoryRouter>);
    assert.equal(screen.getByTestId("members-page").dataset.layout, "phone");
    assert.ok(screen.getAllByTestId(/^member-row-/).length > 0, "the Agents tab lists the agents");
    assert.ok(screen.queryByTestId("members-view-switch") === null, "no usage view");
  });
});
