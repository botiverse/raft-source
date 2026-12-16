import "../../../../tests/helpers/domSetup";

// `?dialog=connect-external-agent` (an announcement's button) opens Connect an external agent on any page,
// once: the query is removed straight away, so a reload or Back doesn't open it again. Only whoever can
// create agents in the open Server gets it, as with the Members page's menu.
import assert from "node:assert/strict";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useParams } from "react-router-dom";
import { afterEach, beforeEach, describe, test } from "vitest";
import { useMembersProfileRedirect } from "../../members/useMembersProfileRedirect";
import { useAgentStore } from "../../../store/agentStore";
import type { Agent } from "../../../store/agentStore";
import { useChannelStore } from "../../../store/channelStore";
import { useServerStore } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { AgentDmLinkIntent } from "../AgentDmLinkIntent";
import { ExternalAgentLinkIntent } from "../ExternalAgentLinkIntent";

const TITLE = "Connect an external agent";

function Where() {
  const location = useLocation();
  return <span data-testid="where">{`${location.pathname}${location.search}${location.hash}`}</span>;
}

function setServer(role: string | null) {
  useServerStore.setState({ current: { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", role, plan: "pro" }, members: [] } as never);
}

function renderAt(entry: string) {
  return render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={[entry]}>
        <ExternalAgentLinkIntent />
        <Where />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

afterEach(() => cleanup());

test("the link opens Connect an external agent and leaves the rest of the address alone", async () => {
  setServer("admin");
  renderAt("/s/server/channel/general?dialog=connect-external-agent&x=1#m-1");
  assert.ok(await screen.findByRole("dialog", { name: TITLE }));
  assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/general?x=1#m-1");
});

test("a member, who can't create agents, gets nothing, and the query is still removed", async () => {
  setServer("member");
  renderAt("/s/server/channel/general?dialog=connect-external-agent");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  assert.ok(screen.queryByRole("dialog", { name: TITLE }) === null, "no dialog for a member");
  assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/general");
});

test("a role that arrives after the link still opens it", async () => {
  setServer(null);
  renderAt("/s/server/channel/general?dialog=connect-external-agent");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  assert.ok(screen.queryByRole("dialog", { name: TITLE }) === null, "not before the role is known");
  act(() => setServer("owner"));
  assert.ok(await screen.findByRole("dialog", { name: TITLE }));
});

test("another dialog's link is left for its own intent", () => {
  setServer("owner");
  renderAt("/s/server/channel/general?dialog=create-joint-channel");
  assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/general?dialog=create-joint-channel");
});

// `?intent=dm` on an agent's profile (Stamp's Message button, #proj-stamp:#274) opens the DM with that
// agent, once, in place of the profile: from /agent/<id> and from the Members page's profile=agent:<id>,
// where a wide screen moves it first. `intent` goes at once; an agent the profile offers no Message for,
// or an openDM that fails, leaves the profile as it was.
const realMatchMedia = window.matchMedia;
let openDmCalls: string[] = [];
let openDmResult: () => Promise<{ id: string }> = async () => ({ id: "dm-new" });

function where() {
  return screen.getByTestId("where").textContent;
}

/** The app's /agent/:agentId route: the Members move on a wide screen, the profile otherwise. */
function AgentRoute() {
  const { agentId } = useParams<{ agentId: string }>();
  return useMembersProfileRedirect("agent", agentId);
}

/** /agent/:agentId/activity: the Members move on its Activity tab, else the activity log alone (no Message button). */
function AgentActivityRoute() {
  const { agentId } = useParams<{ agentId: string }>();
  return useMembersProfileRedirect("agent", agentId, "activity");
}

function agent(id: string, extra: Partial<Agent> = {}): Agent {
  return { id, serverId: "server-1", name: id, displayName: null, avatarUrl: null, description: null, status: "active", model: "m", runtime: "claude", ...extra } as Agent;
}

function setWide(wide: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: wide,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function renderDmAt(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/s/:slug/agent/:agentId" element={<AgentRoute />} />
        <Route path="/s/:slug/agent/:agentId/activity" element={<AgentActivityRoute />} />
        <Route path="*" element={null} />
      </Routes>
      <AgentDmLinkIntent />
      <Where />
    </MemoryRouter>,
  );
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}

describe("?intent=dm on an agent link", () => {
  beforeEach(() => {
    openDmCalls = [];
    openDmResult = async () => ({ id: "dm-new" });
    setWide(false);
    useServerStore.setState({ current: { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", role: "member", plan: "pro" }, members: [] } as never);
    useAgentStore.setState({ agents: [agent("agent-1")], loading: false } as never);
    useChannelStore.setState({
      dmChannels: [],
      openDM: (agentId: string) => {
        openDmCalls.push(agentId);
        return openDmResult();
      },
    } as never);
  });

  afterEach(() => {
    window.matchMedia = realMatchMedia;
  });

  test("the agent's own page opens a new DM with it, in place of the profile", async () => {
    renderDmAt("/s/server/agent/agent-1?intent=dm&x=1");
    await settle();
    assert.deepEqual(openDmCalls, ["agent-1"]);
    assert.equal(where(), "/s/server/dm/dm-new");
  });

  test("a DM already there is opened without asking for a new one", async () => {
    useChannelStore.setState({ dmChannels: [{ id: "dm-old", peerId: "agent-1" }] } as never);
    renderDmAt("/s/server/agent/agent-1?intent=dm");
    await settle();
    assert.deepEqual(openDmCalls, []);
    assert.equal(where(), "/s/server/dm/dm-old");
  });

  test("the Members page's profile=agent:<id> opens it too", async () => {
    renderDmAt("/s/server/members?profile=agent%3Aagent-1&intent=dm");
    await settle();
    assert.deepEqual(openDmCalls, ["agent-1"]);
    assert.equal(where(), "/s/server/dm/dm-new");
  });

  test("on a wide screen the move to the Members page goes first, and the DM opens once", async () => {
    setWide(true);
    let resolve: (dm: { id: string }) => void = () => {};
    openDmResult = () => new Promise((r) => { resolve = r; });
    renderDmAt("/s/server/agent/agent-1?intent=dm");
    await settle();
    assert.equal(where(), "/s/server/members?profile=agent%3Aagent-1", "moved, and intent removed");
    assert.deepEqual(openDmCalls, ["agent-1"]);
    await act(async () => { resolve({ id: "dm-new" }); });
    await settle();
    assert.deepEqual(openDmCalls, ["agent-1"], "once");
    assert.equal(where(), "/s/server/dm/dm-new");
  });

  test("the activity page on a wide screen moves to the Members page, and opens the DM once", async () => {
    setWide(true);
    renderDmAt("/s/server/agent/agent-1/activity?intent=dm");
    await settle();
    assert.deepEqual(openDmCalls, ["agent-1"]);
    assert.equal(where(), "/s/server/dm/dm-new");
  });

  test("the activity log alone (a phone, the host app's Activity tab) has no Message button: nor does the link", async () => {
    renderDmAt("/s/server/agent/agent-1/activity?intent=dm");
    await settle();
    assert.deepEqual(openDmCalls, []);
    assert.equal(where(), "/s/server/agent/agent-1/activity");
  });

  test("it waits for the first agent list, and the param is gone at once", async () => {
    useAgentStore.setState({ agents: [], loading: true } as never);
    renderDmAt("/s/server/agent/agent-1?intent=dm");
    await settle();
    assert.equal(where(), "/s/server/agent/agent-1", "intent removed straight away");
    assert.deepEqual(openDmCalls, []);
    act(() => useAgentStore.setState({ agents: [agent("agent-1")], loading: false } as never));
    await settle();
    assert.deepEqual(openDmCalls, ["agent-1"]);
    assert.equal(where(), "/s/server/dm/dm-new");
  });

  for (const [why, agents] of [
    ["not in this Server's agent list", [agent("agent-2")]],
    ["archived", [agent("agent-1", { deletedAt: "2026-01-01T00:00:00Z" } as Partial<Agent>)]],
    ["a personal assistant", [agent("agent-1", { assistantOwnerUserId: "user-2" })]],
    ["an App Bot removed from its App", [agent("agent-1", { managedByAppInstallId: "install-1", inMemberLists: false } as Partial<Agent>)]],
    ["the RaftBench service", [agent("agent-1", { raftbenchService: true })]],
    ["another Server's agent", [agent("agent-1", { serverId: "server-2" })]],
    ["a channel-summary projection", [agent("agent-1", { profileProjection: "channel_summary" } as Partial<Agent>)]],
  ] as const) {
    test(`an agent that is ${why} leaves the profile as it was, without intent`, async () => {
      useAgentStore.setState({ agents, loading: false } as never);
      renderDmAt("/s/server/agent/agent-1?intent=dm&x=1");
      await settle();
      assert.deepEqual(openDmCalls, []);
      assert.equal(where(), "/s/server/agent/agent-1?x=1");
    });
  }

  test("an openDM that fails leaves the profile as it was", async () => {
    openDmResult = async () => { throw new Error("forbidden"); };
    renderDmAt("/s/server/members?profile=agent%3Aagent-1&intent=dm");
    await settle();
    assert.deepEqual(openDmCalls, ["agent-1"]);
    assert.equal(where(), "/s/server/members?profile=agent%3Aagent-1");
  });

  test("intent on a page that shows no agent is left alone", async () => {
    renderDmAt("/s/server/channel/general?intent=dm");
    await settle();
    assert.deepEqual(openDmCalls, []);
    assert.equal(where(), "/s/server/channel/general?intent=dm");
  });
});
