import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useCallback, useState } from "react";
import type { AppAgentAccess } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { setToastManager } from "../src/components/toastBridge";
import { AppServerVouchSwitch } from "../src/features/apps/AppServerVouchSwitch";
import { InstalledAppAgentAccess } from "../src/features/apps/InstalledAppAgentAccess";
import type { OAuthClientRecord } from "../src/features/apps/connected-apps/oauthClientRecords";
import type { AgentAccessAppRecord } from "../src/features/apps/InstalledAppAgentAccess";
import { MarketplaceInstallConfirm } from "../src/features/apps/MarketplaceInstallConfirm";
import { revealAgentListOnOpen, takeAgentListReveal } from "../src/features/apps/agentListReveal";
import type { ConnectedAppListing } from "../src/features/apps/connected-apps/connectedAppTypes";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// "Who can use it" on an installed App's detail (#proj-apps:#102): the range (All agents /
// Selected agents) asks to confirm in both directions; the detail keeps a summary of who can use
// it and "Choose agents" in one card with the range (#wg-apps-ux:#20), whose dialog holds one switch per agent that acts at
// once (off offers Undo); the agents' sign-in requests come first with Approve / Deny, and up to
// three of them stay on the detail; a member sees only the agents they created (an owner/admin's
// off disabled, its request without buttons), and an App built here has the server vouch (on
// asks as All agents does) in place of the range. Then the install confirmation's choice,
// preselected as the App suggests.

const originalApi = { get: api.get, post: api.post, put: api.put };

const server: Server = {
  id: "server-1",
  name: "Acme Studio",
  avatarUrl: null,
  slug: "acme",
  ownerId: "mia",
  onboardingAgentId: null,
  hideHumansFromMembers: false,
  plan: "pro",
  planDowngradedAt: null,
  role: "owner",
  createdAt: "2026-06-25T00:00:00.000Z",
};

const DAYS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAYS).toISOString();

const PEOPLE = [
  { userId: "mia", name: "mia", displayName: "Mia Chen" },
  { userId: "lee", name: "lee", displayName: "Lee Park" },
];

/** Agent `n` (oldest first), made by `creatorId`. */
function agent(id: string, name: string, creatorId: string, n: number) {
  const creator = PEOPLE.find((person) => person.userId === creatorId);
  return {
    id,
    name: name.toLowerCase(),
    displayName: name,
    avatarUrl: null,
    createdAt: new Date(Date.UTC(2026, 0, n)).toISOString(),
    creatorType: "user",
    creatorId,
    creator: creator ? { type: "human", id: creatorId, name: creator.name, displayName: creator.displayName, avatarUrl: null } : null,
    deletedAt: null,
  };
}

const AGENTS = [
  agent("scout", "Scout", "mia", 1),
  agent("atlas", "Atlas", "lee", 2),
  agent("bugen", "Bugen", "mia", 3),
  agent("mira", "Mira", "lee", 4),
  agent("pika", "Pika", "mia", 5),
  agent("rook", "Rook", "lee", 6),
];

function setViewer(role: Server["role"], userId: string) {
  useAuthStore.setState({ user: { id: userId, email: `${userId}@example.com`, name: userId, displayName: userId }, loading: false, initialized: true } as never);
  const current = { ...server, role };
  useServerStore.setState({
    servers: [current],
    current,
    members: PEOPLE.map((person) => ({ ...person, email: null, description: null, avatarUrl: null, role: person.userId === "mia" ? "owner" : "member", joinedAt: server.createdAt })),
    loading: false,
  } as never);
  useAgentStore.setState({ agents: AGENTS } as never);
}

type Calls = { gets: string[]; puts: Array<{ url: string; body: unknown }>; posts: Array<{ url: string; body: unknown }> };

/** The API: `overview` the pending requests, `preview` the range change's answer (by mode), `put` the writes' answers. */
function serve({
  requests = [] as Array<{ id: string; agentId: string; createdAt: string }>,
  previews = {} as Record<string, unknown>,
  putAnswer = (_url: string, _body: unknown): unknown => ({}),
} = {}): Calls {
  const calls: Calls = { gets: [], puts: [], posts: [] };
  api.get = (async (url: string, config?: { params?: { mode?: string } }) => {
    calls.gets.push(url);
    if (url === "/integrations/overview") {
      return { data: requests.map((request) => ({ ...request, type: "pending", clientId: "tracker" })) };
    }
    if (url === "/integrations/installs/tracker-install/agent-access") return { data: previews[config?.params?.mode ?? ""] };
    throw { response: { status: 404, data: { error: "not found" } } };
  }) as typeof api.get;
  api.put = (async (url: string, body: unknown) => {
    calls.puts.push({ url, body });
    return { data: putAnswer(url, body) };
  }) as unknown as typeof api.put;
  api.post = (async (url: string, body: unknown) => {
    calls.posts.push({ url, body });
    return { data: {} };
  }) as unknown as typeof api.post;
  return calls;
}

/** An owner or admin's read: the server lets them switch every agent listed. */
function everySwitch(access: AppAgentAccess): AppAgentAccess {
  return { ...access, switchableAgentIds: [...access.agentIds, ...access.exceptAgentIds] };
}

const THIRD_PARTY: AgentAccessAppRecord = { appType: "third_party_global", installationId: "tracker-install" };

function renderAccess(access: AppAgentAccess, { record = THIRD_PARTY, onChanged = () => {} }: { record?: AgentAccessAppRecord; onChanged?: () => void } = {}) {
  return render(
    <TestIntlProvider>
      <InstalledAppAgentAccess appId="tracker" appName="Tracker" record={record} access={access} serverName="Acme Studio" onChanged={onChanged} />
    </TestIntlProvider>,
  );
}

/** The "Choose agents" dialog, where the agent list is. */
const listDialog = () => screen.getByTestId("agent-access-dialog");
async function openList(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole("button", { name: "Choose agents" }));
  return await screen.findByTestId("agent-access-dialog");
}
const rowOf = (agentId: string) => within(listDialog()).getByTestId(`agent-access-row-${agentId}`);
const switchOf = (agentId: string) => within(rowOf(agentId)).getByRole("switch");
const rowOrder = () => within(listDialog()).getAllByTestId(/^agent-access-row-/u).map((row) => row.getAttribute("data-testid")?.replace("agent-access-row-", ""));
/** A sign-in request kept on the detail, outside the dialog. */
const pendingRowOf = (agentId: string) => within(screen.getByTestId("agent-access-pending")).getByTestId(`agent-access-row-${agentId}`);
const summaryText = () => ({
  headline: screen.getByTestId("agent-access-summary-headline").textContent,
  detail: screen.queryByTestId("agent-access-summary-detail")?.textContent ?? null,
});

afterEach(() => {
  cleanup();
  Object.assign(api, originalApi);
  setToastManager(null);
});

test("an admin on All agents: every agent in member order, how many are on, and who turned one off and when", async () => {
  setViewer("owner", "mia");
  serve();
  renderAccess(everySwitch({
    allAgents: false,
    mode: "all",
    agentIds: ["scout", "atlas", "bugen", "mira"],
    exceptAgentIds: ["pika", "rook"],
    turnedOff: [
      { agentId: "pika", at: daysAgo(5), byAdmin: true, byUserId: "mia" },
      // Someone no longer on this Server, and a deleted account: no name, never an empty one.
      { agentId: "rook", at: daysAgo(3), byAdmin: false, byUserId: "gone-user" },
    ],
  }));
  const scope = screen.getByTestId("agent-access-scope");
  assert.match(scope.textContent ?? "", /Available to/u);
  // One card: the range, then what it means for the agents (no sentence of its own above the switch).
  assert.equal(scope.textContent, "Available toAll agentsSelected agents");
  assert.ok(within(screen.getByTestId("agent-access-card")).getByTestId("agent-access-summary"));
  assert.equal(within(scope).getByRole("radio", { name: "All agents" }).getAttribute("aria-checked"), "true");
  // The detail sums it up; the list is in the dialog.
  assert.deepEqual(summaryText(), { headline: "6 agents, new ones too.", detail: "Turned off for 2: Pika and Rook" });
  assert.equal(screen.getByTestId("agent-access-summary").getAttribute("data-kind"), "all");
  assert.equal(screen.queryAllByTestId(/^agent-access-row-/u).length, 0, "no agent rows on the detail");
  const dialog = await openList();
  assert.ok(within(dialog).getByRole("heading", { name: "Choose agents for Tracker" }));
  assert.equal(within(dialog).getByTestId("agent-access-count").textContent, "4 of 6 on");
  assert.deepEqual(rowOrder(), ["scout", "atlas", "bugen", "mira", "pika", "rook"]);
  assert.match(rowOf("atlas").textContent ?? "", /Created by Lee Park/u);
  assert.match(rowOf("scout").textContent ?? "", /Created by you/u);
  assert.match(within(rowOf("pika")).getByTestId("agent-access-reason").textContent ?? "", /^Turned off by Mia Chen · \S/u);
  const unnamed = within(rowOf("rook")).getByTestId("agent-access-reason").textContent ?? "";
  assert.match(unnamed, /^Turned off · \S/u, "not a member any more: no name");
  assert.doesNotMatch(unnamed, /by/u);
  assert.ok(screen.queryByTestId("agent-access-search") === null, "no search under nine agents");
});

test("a deleted account that turned an agent off reads Turned off, with the date and no name", async () => {
  setViewer("owner", "mia");
  serve();
  renderAccess(everySwitch({ allAgents: false, mode: "all", agentIds: [], exceptAgentIds: ["scout"], turnedOff: [{ agentId: "scout", at: daysAgo(2), byAdmin: false, byUserId: null }] }));
  await openList();
  assert.match(within(rowOf("scout")).getByTestId("agent-access-reason").textContent ?? "", /^Turned off · \S/u);
});

test("All → Selected agents asks first, naming who turns off and who stays on; orange, focus on Cancel", async () => {
  setViewer("owner", "mia");
  const calls = serve({ previews: { selected: { mode: "selected", turningOff: ["bugen", "mira"], stayingOn: ["scout"], turningOn: [], stayingOff: [] } } });
  const changed: string[] = [];
  renderAccess(everySwitch({ allAgents: true, mode: "all", agentIds: ["scout", "bugen", "mira"], exceptAgentIds: [] }), { onChanged: () => changed.push("load") });
  fireEvent.click(screen.getByRole("radio", { name: "Selected agents" }));
  const dialog = await screen.findByRole("dialog");
  assert.ok(within(dialog).getByText("Turn off Tracker for 2 agents?"));
  assert.ok(within(dialog).getByText("Only selected agents will be able to use it. New agents start off."));
  const changing = within(dialog).getByTestId("agent-access-change-changing");
  assert.match(changing.textContent ?? "", /Turns off · 2/u);
  assert.deepEqual(within(changing).getAllByTestId("agent-access-change-agent").map((row) => row.textContent), ["Bugen", "Mira"]);
  const staying = within(dialog).getByTestId("agent-access-change-staying");
  assert.match(staying.textContent ?? "", /Stays on · 1/u);
  assert.deepEqual(within(staying).getAllByTestId("agent-access-change-agent").map((row) => row.textContent), ["Scout"]);
  await waitFor(() => assert.equal(document.activeElement?.textContent, "Cancel"));
  const confirm = within(dialog).getByTestId("agent-access-change-confirm-button");
  assert.equal(confirm.textContent, "Turn off for 2 agents");
  assert.equal(confirm.getAttribute("data-variant") ?? confirm.className.match(/warning/u)?.[0], "warning");
  // Nothing changed until it is confirmed: the control (under the dialog) still shows All agents.
  assert.equal(screen.getByRole("radio", { name: "All agents", hidden: true }).getAttribute("aria-checked"), "true");
  assert.deepEqual(calls.puts, []);
  fireEvent.click(confirm);
  await waitFor(() => assert.ok(screen.queryByRole("dialog") === null, "the dialog closed"));
  assert.deepEqual(calls.puts, [{
    url: "/integrations/installs/tracker-install/agent-access",
    body: { mode: "selected", expected: { turningOff: ["bugen", "mira"], stayingOn: ["scout"] } },
  }]);
  assert.deepEqual(changed, ["load"]);
});

test("Selected → All agents asks too, naming who turns on and who stays off (names only); pink; a changed set shows the fresh lists", async () => {
  setViewer("owner", "mia");
  let attempt = 0;
  const calls = serve({
    previews: { all: { mode: "all", turningOn: ["bugen"], stayingOff: ["pika"], turningOff: [], stayingOn: [] } },
  });
  api.put = (async (url: string, body: unknown) => {
    calls.puts.push({ url, body });
    attempt += 1;
    if (attempt === 1) {
      throw { response: { status: 409, data: { code: "agent_access_changed", preview: { mode: "all", turningOn: ["bugen", "mira"], stayingOff: ["pika"], turningOff: [], stayingOn: [] } } } };
    }
    return { data: {} };
  }) as unknown as typeof api.put;
  renderAccess(everySwitch({
    allAgents: false,
    mode: "selected",
    agentIds: ["scout"],
    exceptAgentIds: ["bugen", "mira", "pika"],
    turnedOff: [{ agentId: "pika", at: daysAgo(4), byAdmin: true, byUserId: "mia" }],
  }));
  assert.deepEqual(summaryText(), { headline: "Scout. New agents start off.", detail: null });
  fireEvent.click(screen.getByRole("radio", { name: "All agents" }));
  const dialog = await screen.findByRole("dialog");
  assert.ok(within(dialog).getByText("Turn on Tracker for 1 agent?"));
  assert.ok(within(dialog).getByText("New agents will be able to use it too."));
  const staying = within(dialog).getByTestId("agent-access-change-staying");
  assert.match(staying.textContent ?? "", /Stays off · 1/u);
  assert.deepEqual(within(staying).getAllByTestId("agent-access-change-agent").map((row) => row.textContent), ["Pika"], "names only, not who turned them off");
  assert.equal(within(dialog).getByTestId("agent-access-change-confirm-button").textContent, "Turn on for 1 agent");
  await waitFor(() => assert.equal(document.activeElement?.textContent, "Cancel"));

  fireEvent.click(within(dialog).getByTestId("agent-access-change-confirm-button"));
  assert.ok(await within(dialog).findByText("The agents this changes are different now. Check the lists again."));
  assert.ok(within(dialog).getByText("Turn on Tracker for 2 agents?"));
  fireEvent.click(within(dialog).getByTestId("agent-access-change-confirm-button"));
  await waitFor(() => assert.ok(screen.queryByRole("dialog") === null, "the dialog closed"));
  assert.deepEqual(calls.puts.map((put) => put.body), [
    { mode: "all", expected: { turningOn: ["bugen"], stayingOff: ["pika"] } },
    { mode: "all", expected: { turningOn: ["bugen", "mira"], stayingOff: ["pika"] } },
  ]);
});

test("a member who created agents: the range read-only, only their agents, an admin's off disabled, its request without buttons", async () => {
  setViewer("member", "lee");
  serve({ requests: [{ id: "req-mira", agentId: "mira", createdAt: daysAgo(0.01) }, { id: "req-rook", agentId: "rook", createdAt: daysAgo(0.1) }] });
  renderAccess({
    allAgents: false,
    mode: "selected",
    agentIds: ["scout", "atlas"],
    exceptAgentIds: ["bugen", "mira", "pika", "rook"],
    // A member's read: their own agents' entries, no one named; the agents they created are theirs to switch.
    turnedOff: [{ agentId: "rook", at: daysAgo(2), byAdmin: true }],
    switchableAgentIds: ["atlas", "mira", "rook"],
  });
  const scope = screen.getByTestId("agent-access-scope");
  assert.equal(scope.textContent, "Available toSelected agents. An owner or admin chooses.");
  assert.ok(within(scope).queryByRole("radio") === null, "no control");
  // The summary: how many of Lee's agents can use it, and which.
  const summary = screen.getByTestId("agent-access-summary");
  assert.equal(summary.getAttribute("data-kind"), "yours");
  assert.deepEqual(summaryText(), { headline: "1 of your 3 agents can use it.", detail: "Atlas" });
  // Mira's request waits for Lee (its creator): on the detail, with Approve request / Deny request. Rook's, which Lee can't answer, only in the dialog.
  await waitFor(() => assert.ok(within(pendingRowOf("mira")).getByRole("button", { name: "Approve request" })));
  assert.ok(within(screen.getByTestId("agent-access-pending")).queryByTestId("agent-access-row-rook") === null);
  const dialog = await openList();
  assert.ok(within(dialog).getByText("Your agents"));
  assert.ok(within(dialog).queryByTestId("agent-access-count") === null);
  // Requests first, then the rest in member order; only Lee's agents.
  assert.deepEqual(rowOrder(), ["mira", "rook", "atlas"]);
  assert.equal(within(dialog).getByTestId("agent-access-others").textContent, "An owner or admin chooses for the other 3 agents.");
  assert.ok(within(rowOf("mira")).getByRole("button", { name: "Approve request" }));
  assert.match(within(rowOf("mira")).getByTestId("agent-access-asked").textContent ?? "", /^Asked to sign in · /u);
  // Rook: an admin turned it off; why, then its request, with no buttons (that says who can).
  assert.ok(within(rowOf("rook")).queryByRole("button") === null);
  assert.match(within(rowOf("rook")).getByTestId("agent-access-reason").textContent ?? "", /^Turned off by an admin · \S/u);
  assert.match(within(rowOf("rook")).getByTestId("agent-access-asked").textContent ?? "", /^Asked to sign in · \S+/u);
  assert.doesNotMatch(rowOf("rook").textContent ?? "", /only an owner or admin/u);
  assert.equal(switchOf("atlas").getAttribute("aria-checked"), "true");
});

test("a member's agent an admin turned off, with no request: disabled, Turned off by an admin and the date", async () => {
  setViewer("member", "lee");
  serve();
  renderAccess({ allAgents: false, mode: "all", agentIds: ["atlas"], exceptAgentIds: ["rook"], turnedOff: [{ agentId: "rook", at: daysAgo(2), byAdmin: true }], switchableAgentIds: ["atlas", "rook"] });
  assert.equal(screen.getByTestId("agent-access-scope").textContent, "Available toAll agents. An owner or admin chooses.");
  assert.deepEqual(summaryText(), { headline: "1 of your 2 agents can use it.", detail: "Turned off for 1: Rook" });
  await openList();
  const rook = rowOf("rook");
  assert.equal(rook.getAttribute("aria-disabled"), "true");
  assert.match(within(rook).getByTestId("agent-access-reason").textContent ?? "", /^Turned off by an admin · \S/u);
  assert.ok(switchOf("rook").hasAttribute("data-disabled") || switchOf("rook").getAttribute("aria-disabled") === "true");
});

test("an admin answers a sign-in request: Approve (remembered) and Deny", async () => {
  setViewer("owner", "mia");
  const calls = serve({ requests: [{ id: "req-1", agentId: "bugen", createdAt: daysAgo(0.01) }, { id: "req-2", agentId: "mira", createdAt: daysAgo(0.02) }] });
  renderAccess(everySwitch({ allAgents: false, mode: "selected", agentIds: ["scout"], exceptAgentIds: ["bugen", "mira"] }));
  // The requests wait on the detail itself, without opening the dialog.
  const bugen = await waitFor(() => {
    const row = pendingRowOf("bugen");
    assert.equal(row.getAttribute("data-pending"), "");
    return row;
  });
  assert.match(bugen.textContent ?? "", /Pending/u);
  assert.ok(screen.queryByTestId("agent-access-more-waiting") === null, "two: no more waiting");
  fireEvent.click(within(bugen).getByRole("button", { name: "Approve request" }));
  await waitFor(() => assert.deepEqual(calls.posts[0], { url: "/integrations/requests/req-1/approve", body: { remember: true } }));
  fireEvent.click(within(pendingRowOf("mira")).getByRole("button", { name: "Deny request" }));
  await waitFor(() => assert.deepEqual(calls.posts[1], { url: "/integrations/requests/req-2/deny", body: {} }));
  // An answer reads the requests again.
  await waitFor(() => assert.equal(calls.gets.filter((url) => url === "/integrations/overview").length, 3));
});

/**
 * The section over a server that keeps the switches: each PUT turns the agent on or off there, and
 * each refresh reads what the server held when it was asked, landing when `land` lets it (in order
 * by default: at once).
 */
function renderLive(initial: AppAgentAccess, { held = false, requests = [] as Array<{ id: string; agentId: string; createdAt: string }> } = {}) {
  let server = everySwitch(initial);
  const waiting: Array<() => void> = [];
  const calls = serve({
    requests,
    putAnswer: (url, body) => {
      const agentId = url.split("/")[3]!;
      const enabled = (body as { enabled: boolean }).enabled;
      const ids = [...server.agentIds, ...server.exceptAgentIds];
      const on = new Set(server.agentIds);
      if (enabled) on.add(agentId);
      else on.delete(agentId);
      server = { ...server, agentIds: ids.filter((id) => on.has(id)), exceptAgentIds: ids.filter((id) => !on.has(id)) };
      return {};
    },
  });
  function Live() {
    const [access, setAccess] = useState(server);
    const onChanged = useCallback(async () => {
      const read = server;
      if (held) await new Promise<void>((resolve) => { waiting.push(resolve); });
      setAccess(read);
    }, []);
    return <InstalledAppAgentAccess appId="tracker" appName="Tracker" record={THIRD_PARTY} access={access} serverName="Acme Studio" onChanged={onChanged} />;
  }
  render(<TestIntlProvider><Live /></TestIntlProvider>);
  return { calls, land: async () => { await act(async () => { waiting.shift()?.(); }); }, waiting };
}

test("a switch acts at once; turning one off offers Undo, which turns it back on", async () => {
  setViewer("owner", "mia");
  const toasts: Array<{ title: string; action?: string; undo?: () => void }> = [];
  setToastManager({ add: (toast) => { toasts.push({ title: toast.title, action: toast.actionProps?.children, undo: toast.actionProps?.onClick }); return `t-${toasts.length}`; } });
  const { calls } = renderLive({ allAgents: true, mode: "all", agentIds: ["scout", "atlas"], exceptAgentIds: [] });
  assert.deepEqual(summaryText(), { headline: "2 agents, new ones too.", detail: null });
  await openList();
  fireEvent.click(switchOf("atlas"));
  await waitFor(() => assert.deepEqual(calls.puts, [{ url: "/integrations/agents/atlas/apps/tracker", body: { enabled: false } }]));
  assert.equal(screen.getAllByRole("dialog").length, 1, "no confirm: only the list's dialog");
  await waitFor(() => assert.equal(switchOf("atlas").getAttribute("aria-checked"), "false"));
  assert.deepEqual(toasts.map((toast) => [toast.title, toast.action]), [["Turned off Tracker for Atlas", "Undo"]]);
  // The summary behind the dialog follows the switch.
  assert.deepEqual(summaryText(), { headline: "2 agents, new ones too.", detail: "Turned off for 1: Atlas" });
  // It keeps its place.
  assert.deepEqual(rowOrder(), ["scout", "atlas"]);
  act(() => toasts[0]!.undo!());
  await waitFor(() => assert.deepEqual(calls.puts.at(-1), { url: "/integrations/agents/atlas/apps/tracker", body: { enabled: true } }));
  await waitFor(() => assert.equal(switchOf("atlas").getAttribute("aria-checked"), "true"));
  assert.equal(toasts.length, 1, "turning it back on offers nothing");
  // No footer: × closes it, and focus goes back to Choose agents.
  assert.ok(within(listDialog()).queryByRole("button", { name: "Done" }) === null);
  fireEvent.click(within(listDialog()).getByRole("button", { name: "Close" }));
  await waitFor(() => assert.ok(screen.queryByTestId("agent-access-dialog") === null));
  await waitFor(() => assert.ok(document.activeElement === screen.getByRole("button", { name: "Choose agents" }), "focus back on Choose agents"));
  assert.deepEqual(summaryText(), { headline: "2 agents, new ones too.", detail: null });
});

test("an App built here: the server vouch in place of the range; on asks as All agents does, off acts at once", async () => {
  setViewer("owner", "mia");
  const calls = serve();
  renderAccess(
    everySwitch({ allAgents: false, agentIds: ["scout"], exceptAgentIds: ["atlas", "pika"], turnedOff: [{ agentId: "pika", at: daysAgo(1), byAdmin: true, byUserId: "mia" }] }),
    { record: { appType: "server_local", installationId: "own-install", serverVouched: false } },
  );
  assert.ok(screen.queryByTestId("agent-access-scope") === null, "no Available to");
  const vouch = screen.getByTestId("connected-app-server-vouch");
  assert.equal(vouch.textContent, "All agents on this server can use itNo approval needed for each agent.");
  // Without the vouch it reads as Selected agents: the agents that are on.
  assert.equal(screen.getByTestId("agent-access-summary").getAttribute("data-kind"), "selected");
  assert.deepEqual(summaryText(), { headline: "Scout. New agents start off.", detail: null });
  assert.equal(screen.getByTestId("agent-access-summary-faces").querySelectorAll("[data-face-key]").length, 1);
  fireEvent.click(within(vouch).getByRole("switch"));
  const dialog = await screen.findByRole("dialog");
  assert.ok(within(dialog).getByText("Turn on Tracker for 1 agent?"));
  // What the vouch means beyond the agents is said here, not on the row.
  assert.ok(within(dialog).getByText("New agents will be able to use it too. It keeps working if whoever made it leaves or stops being an admin. Turning it off later only stops new access."));
  assert.deepEqual(within(within(dialog).getByTestId("agent-access-change-changing")).getAllByTestId("agent-access-change-agent").map((row) => row.textContent), ["Atlas"]);
  assert.deepEqual(within(within(dialog).getByTestId("agent-access-change-staying")).getAllByTestId("agent-access-change-agent").map((row) => row.textContent), ["Pika"]);
  assert.deepEqual(calls.puts, []);
  fireEvent.click(within(dialog).getByTestId("agent-access-change-confirm-button"));
  await waitFor(() => assert.deepEqual(calls.puts, [{ url: "/integrations/clients/tracker/server-vouch", body: { vouched: true } }]));
  cleanup();

  renderAccess(everySwitch({ allAgents: true, agentIds: ["scout"], exceptAgentIds: [] }), { record: { appType: "server_local", installationId: "own-install", serverVouched: true } });
  // With the vouch it reads as All agents.
  assert.deepEqual(summaryText(), { headline: "1 agent, new ones too.", detail: null });
  fireEvent.click(within(screen.getByTestId("connected-app-server-vouch")).getByRole("switch"));
  await waitFor(() => assert.deepEqual(calls.puts.at(-1), { url: "/integrations/clients/tracker/server-vouch", body: { vouched: false } }));
  assert.ok(screen.queryByRole("dialog") === null);
});

test("no agents yet: the range stays, and the list says so", async () => {
  setViewer("owner", "mia");
  serve();
  renderAccess({ allAgents: true, mode: "all", agentIds: [], exceptAgentIds: [] });
  assert.ok(within(screen.getByTestId("agent-access-card")).getByTestId("agent-access-no-agents"), "in the card");
  assert.equal(screen.getByTestId("agent-access-no-agents").textContent, "No agents in Acme Studio yet.");
  assert.ok(screen.queryByTestId("agent-access-summary") === null);
  assert.ok(screen.queryByRole("button", { name: "Choose agents" }) === null, "nothing to choose");
});

test("from nine agents the list has a search", async () => {
  setViewer("owner", "mia");
  serve();
  const many = Array.from({ length: 9 }, (_, index) => agent(`a${index}`, `Agent${index}`, "mia", index + 1));
  useAgentStore.setState({ agents: many } as never);
  renderAccess(everySwitch({ allAgents: true, mode: "all", agentIds: many.map((item) => item.id), exceptAgentIds: [] }));
  const dialog = await openList();
  const search = within(dialog).getByTestId("agent-access-search");
  await waitFor(() => assert.ok(document.activeElement === search, "focus starts in the search"));
  fireEvent.change(search, { target: { value: "agent3" } });
  assert.deepEqual(rowOrder(), ["a3"]);
  fireEvent.change(search, { target: { value: "nobody" } });
  assert.equal(within(dialog).getByTestId("agent-access-no-match").textContent, "No agents match");
});

function listing(agentAccessDefault: "all" | "selected"): ConnectedAppListing {
  return {
    id: "tips",
    clientId: "raft-tips",
    name: "Raft Tips",
    category: "Productivity",
    developer: "Botiverse",
    description: "A short tip each morning.",
    homepageUrl: null,
    homepageDomain: "",
    callbackDomain: "",
    logoUrl: null,
    defaultLogoSeed: "raft-tips",
    installed: false,
    official: false,
    marketplaceInstallBadge: { kind: "none" },
    allowedScopes: ["openid"],
    appNotificationGroups: [],
    appNotificationEvents: [],
    appNotificationReviewPending: false,
    appNotificationPendingGroups: [],
    appNotificationPendingEvents: [],
    promptTextFields: { name: null, description: null, whenToUse: null },
    promptTextRevisionId: null,
    agentAccessDefault,
  } as ConnectedAppListing;
}

function renderInstall(agentAccessDefault: "all" | "selected", onConfirm: (choice: string) => void) {
  return render(
    <TestIntlProvider>
      <MarketplaceInstallConfirm
        listing={listing(agentAccessDefault)}
        serverName="Acme Studio"
        promptTextConsent={false}
        saving={false}
        errorBanner={null}
        installWithBot
        onBotCheckedChange={() => {}}
        onCancel={() => {}}
        onConfirm={onConfirm}
      />
    </TestIntlProvider>,
  );
}

test("the install confirmation preselects the App's suggestion, says so for Selected agents, and adds with the choice", async () => {
  setViewer("owner", "mia");
  const chosen: string[] = [];
  renderInstall("selected", (choice) => chosen.push(choice));
  const choice = screen.getByTestId("apps-install-agent-access");
  assert.match(choice.textContent ?? "", /Who can use it/u);
  assert.equal(within(choice).getByRole("radio", { name: /Selected agents/u }).getAttribute("aria-checked"), "true");
  assert.equal(screen.getByTestId("apps-install-agent-access-suggests").textContent, "Raft Tips suggests Selected agents.");
  fireEvent.click(screen.getByTestId("apps-install-confirm-add"));
  assert.deepEqual(chosen, ["selected"]);
  // Its details will open on the agent list once it is added.
  assert.equal(takeAgentListReveal("tips"), true);
  cleanup();

  renderInstall("all", (choice) => chosen.push(choice));
  assert.equal(within(screen.getByTestId("apps-install-agent-access")).getByRole("radio", { name: /All agents/u }).getAttribute("aria-checked"), "true");
  assert.ok(screen.queryByTestId("apps-install-agent-access-suggests") === null);
  fireEvent.click(screen.getByTestId("apps-install-agent-access-selected"));
  fireEvent.click(screen.getByTestId("apps-install-confirm-add"));
  assert.deepEqual(chosen, ["selected", "selected"]);
  assert.equal(takeAgentListReveal("tips"), true);
  assert.equal(takeAgentListReveal("tips"), false, "once");
});

test("the App editor points to the details for the server vouch once the App has them; without, the switch stays", async () => {
  setViewer("owner", "mia");
  const opened: string[] = [];
  const client = { id: "own", appType: "server_local", installationId: "own-install", serverVouched: false } as OAuthClientRecord;
  render(
    <TestIntlProvider>
      <AppServerVouchSwitch client={client} onUpdated={() => {}} onError={() => {}} onOpenDetails={() => opened.push("details")} />
    </TestIntlProvider>,
  );
  const moved = screen.getByTestId("connected-app-server-vouch-moved");
  assert.match(moved.textContent ?? "", /Which agents can use it is set on this app’s details\./u);
  assert.ok(screen.queryByRole("switch") === null, "one place to set it");
  fireEvent.click(within(moved).getByRole("button", { name: "Open details" }));
  assert.deepEqual(opened, ["details"]);
  cleanup();

  render(
    <TestIntlProvider>
      <AppServerVouchSwitch client={{ ...client, installationId: null }} onUpdated={() => {}} onError={() => {}} onOpenDetails={() => {}} />
    </TestIntlProvider>,
  );
  assert.ok(screen.getByTestId("connected-app-server-vouch-switch"));
});

test("two switches flipped at once: an earlier refresh, read before the second write, doesn't flash it back", async () => {
  setViewer("owner", "mia");
  setToastManager({ add: () => "t" });
  const { land, waiting } = renderLive({ allAgents: true, mode: "all", agentIds: ["scout", "atlas"], exceptAgentIds: [] }, { held: true });
  await openList();
  fireEvent.click(switchOf("scout"));
  await waitFor(() => assert.equal(waiting.length, 1, "Scout's refresh is on its way"));
  fireEvent.click(switchOf("atlas"));
  await waitFor(() => assert.equal(waiting.length, 2, "Atlas's too"));
  // Scout's refresh read the server before Atlas's write: Atlas still on there.
  await land();
  assert.equal(switchOf("scout").getAttribute("aria-checked"), "false");
  assert.equal(switchOf("atlas").getAttribute("aria-checked"), "false", "Atlas stays as flipped until its own refresh");
  await land();
  assert.equal(switchOf("atlas").getAttribute("aria-checked"), "false");
});

test("a member's switches are the server's switchableAgentIds, not who the agent store says created them", async () => {
  setViewer("member", "lee");
  const calls = serve();
  // Scout is Mia's but the server lets Lee switch it; Mira and Rook are Lee's but the server doesn't.
  renderAccess({ allAgents: true, mode: "all", agentIds: AGENTS.map((item) => item.id), exceptAgentIds: [], switchableAgentIds: ["scout", "atlas"] });
  assert.deepEqual(summaryText(), { headline: "2 of your 2 agents can use it.", detail: null });
  await openList();
  assert.deepEqual(rowOrder(), ["scout", "atlas"]);
  assert.equal(within(listDialog()).getByTestId("agent-access-others").textContent, "An owner or admin chooses for the other 4 agents.");
  assert.ok(!switchOf("scout").hasAttribute("data-disabled") && switchOf("scout").getAttribute("aria-disabled") !== "true");
  fireEvent.click(switchOf("scout"));
  await waitFor(() => assert.deepEqual(calls.puts, [{ url: "/integrations/agents/scout/apps/tracker", body: { enabled: false } }]));
});

test("an owner or admin sees every agent, and a switch the server doesn't list for them is disabled, its request unanswerable", async () => {
  setViewer("owner", "mia");
  serve({ requests: [{ id: "req-pika", agentId: "pika", createdAt: daysAgo(0.01) }] });
  renderAccess({ allAgents: false, mode: "all", agentIds: ["scout", "atlas"], exceptAgentIds: ["pika"], switchableAgentIds: ["scout", "pika"] });
  await openList();
  const disabled = (agentId: string) => switchOf(agentId).hasAttribute("data-disabled") || switchOf(agentId).getAttribute("aria-disabled") === "true";
  assert.equal(disabled("scout"), false);
  assert.equal(disabled("atlas"), true, "not in switchableAgentIds");
  await waitFor(() => assert.equal(rowOf("pika").getAttribute("data-pending"), ""));
  assert.ok(within(rowOf("pika")).getByRole("button", { name: "Approve request" }), "switchable: its request is answerable");
  cleanup();

  // An older server sends no switchableAgentIds: nothing reads as switchable (the server decides anyway).
  const later = serve({ requests: [{ id: "req-pika", agentId: "pika", createdAt: daysAgo(0.01) }] });
  renderAccess({ allAgents: false, mode: "all", agentIds: ["scout", "atlas"], exceptAgentIds: ["pika"] });
  // A request no one here can answer doesn't wait on the detail.
  await waitFor(() => assert.ok(later.gets.includes("/integrations/overview")));
  assert.ok(screen.queryByTestId("agent-access-pending") === null);
  await openList();
  assert.equal(disabled("scout"), true);
  assert.equal(disabled("atlas"), true);
  await waitFor(() => assert.equal(rowOf("pika").getAttribute("data-pending"), ""));
  assert.ok(within(rowOf("pika")).queryByRole("button") === null);
});

test("a switch doesn't read the overview again: off drops that agent's request, which the server withdrew; on leaves the requests", async () => {
  setViewer("owner", "mia");
  setToastManager({ add: () => "t" });
  // Atlas is on, so its request isn't shown; Scout's is off with a request (Pending).
  const { calls } = renderLive(
    { allAgents: false, mode: "all", agentIds: ["atlas", "bugen"], exceptAgentIds: ["scout"] },
    { requests: [{ id: "req-atlas", agentId: "atlas", createdAt: daysAgo(0.02) }, { id: "req-scout", agentId: "scout", createdAt: daysAgo(0.01) }] },
  );
  const overviewReads = () => calls.gets.filter((url) => url === "/integrations/overview").length;
  await waitFor(() => assert.equal(pendingRowOf("scout").getAttribute("data-pending"), ""));
  await openList();
  assert.equal(rowOf("scout").getAttribute("data-pending"), "");
  assert.equal(overviewReads(), 1);

  fireEvent.click(switchOf("atlas"));
  await waitFor(() => assert.equal(switchOf("atlas").getAttribute("aria-checked"), "false"));
  assert.equal(rowOf("atlas").getAttribute("data-pending"), null, "its request went with the switch, without a read");
  fireEvent.click(switchOf("bugen"));
  await waitFor(() => assert.equal(switchOf("bugen").getAttribute("aria-checked"), "false"));
  fireEvent.click(switchOf("atlas"));
  await waitFor(() => assert.equal(switchOf("atlas").getAttribute("aria-checked"), "true"));
  assert.equal(rowOf("scout").getAttribute("data-pending"), "", "another agent's request stays");
  assert.equal(overviewReads(), 1, "no switch read the overview");
});

test("Selected agents: the faces and names of the agents that are on, the first few then how many more; none on says so", async () => {
  setViewer("owner", "mia");
  serve();
  renderAccess(everySwitch({ allAgents: false, mode: "selected", agentIds: ["scout", "atlas", "bugen", "mira", "pika"], exceptAgentIds: ["rook"] }));
  assert.equal(screen.getByTestId("agent-access-summary").getAttribute("data-kind"), "selected");
  assert.deepEqual(summaryText(), { headline: "Scout, Atlas and 3 more. New agents start off.", detail: null });
  assert.equal(screen.getByTestId("agent-access-summary-faces").querySelectorAll("[data-face-key]").length, 3, "three faces");
  cleanup();

  renderAccess(everySwitch({ allAgents: false, mode: "selected", agentIds: [], exceptAgentIds: ["scout", "atlas"] }));
  assert.deepEqual(summaryText(), { headline: "No agents turned on yet. New agents start off.", detail: null });
  assert.ok(screen.queryByTestId("agent-access-summary-faces") === null);
  assert.ok(screen.getByRole("button", { name: "Choose agents" }));
});

test("with thirty agents the detail draws no agent row: the summary names the first few, the dialog holds them all", async () => {
  setViewer("owner", "mia");
  serve();
  const many = Array.from({ length: 30 }, (_, index) => agent(`a${index}`, `Agent${index}`, "mia", index + 1));
  useAgentStore.setState({ agents: many } as never);
  const ids = many.map((item) => item.id);
  renderAccess(everySwitch({ allAgents: false, mode: "all", agentIds: ids.slice(4), exceptAgentIds: ids.slice(0, 4) }));
  assert.deepEqual(summaryText(), { headline: "30 agents, new ones too.", detail: "Turned off for 4: Agent0, Agent1 and 2 more" });
  assert.equal(screen.queryAllByTestId(/^agent-access-row-/u).length, 0);
  assert.ok(screen.queryByTestId("agent-access-search") === null);
  const dialog = await openList();
  assert.equal(within(dialog).getAllByTestId(/^agent-access-row-/u).length, 30);
  assert.equal(within(dialog).getByTestId("agent-access-count").textContent, "26 of 30 on");
});

test("more than three sign-in requests: three wait on the detail, the rest open the dialog", async () => {
  setViewer("owner", "mia");
  const requested = ["scout", "atlas", "bugen", "mira", "pika"];
  serve({ requests: requested.map((agentId, index) => ({ id: `req-${agentId}`, agentId, createdAt: daysAgo(0.01 * (index + 1)) })) });
  renderAccess(everySwitch({ allAgents: false, mode: "selected", agentIds: ["rook"], exceptAgentIds: requested }));
  const pending = await screen.findByTestId("agent-access-pending");
  await waitFor(() => assert.equal(within(pending).getAllByTestId(/^agent-access-row-/u).length, 3));
  const more = within(pending).getByTestId("agent-access-more-waiting");
  assert.equal(more.textContent, "2 more waiting");
  fireEvent.click(more);
  const dialog = await screen.findByTestId("agent-access-dialog");
  assert.equal(within(dialog).getAllByTestId(/^agent-access-row-/u).filter((row) => row.getAttribute("data-pending") === "").length, 5, "every request is in the dialog");
  // Closed, focus goes to Choose agents (the row that opened it may be gone once requests are answered).
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  await waitFor(() => assert.ok(document.activeElement === screen.getByRole("button", { name: "Choose agents" }), "focus on Choose agents"));
});

test("an App just added for selected agents opens on its list: the dialog", async () => {
  setViewer("owner", "mia");
  serve();
  revealAgentListOnOpen("tracker");
  renderAccess(everySwitch({ allAgents: false, mode: "selected", agentIds: [], exceptAgentIds: ["scout", "atlas"] }));
  const dialog = await screen.findByTestId("agent-access-dialog");
  assert.deepEqual(within(dialog).getAllByTestId(/^agent-access-row-/u).map((row) => row.getAttribute("data-testid")), ["agent-access-row-scout", "agent-access-row-atlas"]);
  assert.equal(takeAgentListReveal("tracker"), false, "taken once");
});

test("the reveal mark is taken once the access is read, even with no agent to show: a later opening doesn't open the dialog", async () => {
  setViewer("owner", "mia");
  serve();
  // Added for selected agents, but no agent of this server is in the agent store yet: no row, no button.
  useAgentStore.setState({ agents: [] } as never);
  revealAgentListOnOpen("tracker");
  renderAccess(everySwitch({ allAgents: false, mode: "selected", agentIds: [], exceptAgentIds: ["scout", "atlas"] }));
  assert.ok(screen.queryByRole("button", { name: "Choose agents" }) === null);
  await waitFor(() => assert.equal(takeAgentListReveal("tracker"), false, "the mark was taken"));
  cleanup();

  // Opened again later, with the agents there: the list stays closed.
  useAgentStore.setState({ agents: AGENTS } as never);
  renderAccess(everySwitch({ allAgents: false, mode: "selected", agentIds: [], exceptAgentIds: ["scout", "atlas"] }));
  assert.ok(screen.getByRole("button", { name: "Choose agents" }));
  await act(async () => { await Promise.resolve(); });
  assert.ok(screen.queryByTestId("agent-access-dialog") === null);
});

test("Undo after the dialog closed with × still turns the agent back on", async () => {
  setViewer("owner", "mia");
  const toasts: Array<{ undo?: () => void }> = [];
  setToastManager({ add: (toast) => { toasts.push({ undo: toast.actionProps?.onClick }); return `t-${toasts.length}`; } });
  const { calls } = renderLive({ allAgents: true, mode: "all", agentIds: ["scout", "atlas"], exceptAgentIds: [] });
  await openList();
  fireEvent.click(switchOf("atlas"));
  await waitFor(() => assert.equal(toasts.length, 1));
  fireEvent.click(within(listDialog()).getByRole("button", { name: "Close" }));
  await waitFor(() => assert.ok(screen.queryByTestId("agent-access-dialog") === null));
  act(() => toasts[0]!.undo!());
  await waitFor(() => assert.deepEqual(calls.puts.at(-1), { url: "/integrations/agents/atlas/apps/tracker", body: { enabled: true } }));
  await waitFor(() => assert.deepEqual(summaryText(), { headline: "2 agents, new ones too.", detail: null }));
});

test("the dialog goes with the last row: no agent left to show hides it and its error shows on the detail; it was never closed, so it is back with the rows", async () => {
  setViewer("owner", "mia");
  serve();
  const withAgents = everySwitch({ allAgents: true, mode: "all", agentIds: ["scout", "atlas"], exceptAgentIds: [] });
  const none: AppAgentAccess = { allAgents: true, mode: "all", agentIds: [], exceptAgentIds: [], switchableAgentIds: [] };
  const view = (access: AppAgentAccess) => (
    <TestIntlProvider>
      <InstalledAppAgentAccess appId="tracker" appName="Tracker" record={THIRD_PARTY} access={access} serverName="Acme Studio" onChanged={() => {}} />
    </TestIntlProvider>
  );
  api.put = (async () => { throw { response: { status: 500, data: {} } }; }) as unknown as typeof api.put;
  const { rerender } = render(view(withAgents));
  await openList();
  fireEvent.click(switchOf("atlas"));
  assert.ok(await within(listDialog()).findByText("Couldn’t change Atlas. Try again."));
  rerender(view(none));
  await waitFor(() => assert.ok(screen.queryByTestId("agent-access-dialog") === null));
  assert.equal(screen.getByTestId("agent-access-no-agents").textContent, "No agents in Acme Studio yet.");
  assert.ok(screen.getByText("Couldn’t change Atlas. Try again."), "the error, on the detail now");
  // A read that brings the rows back (a reload's blip) brings back the dialog no one closed.
  rerender(view(withAgents));
  assert.ok(await screen.findByTestId("agent-access-dialog"));
});

test("a switch that fails says so inside the dialog; closing it leaves the detail without it", async () => {
  setViewer("owner", "mia");
  serve();
  api.put = (async () => { throw { response: { status: 500, data: {} } }; }) as unknown as typeof api.put;
  renderAccess(everySwitch({ allAgents: true, mode: "all", agentIds: ["scout", "atlas"], exceptAgentIds: [] }));
  const dialog = await openList();
  fireEvent.click(switchOf("atlas"));
  assert.ok(await within(dialog).findByText("Couldn’t change Atlas. Try again."));
  await waitFor(() => assert.equal(switchOf("atlas").getAttribute("aria-checked"), "true", "back as the server has it"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  await waitFor(() => assert.ok(screen.queryByTestId("agent-access-dialog") === null));
  assert.ok(screen.queryByText("Couldn’t change Atlas. Try again.") === null);
});
