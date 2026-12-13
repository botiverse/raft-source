// The Activity tab's views beyond Overview and Raw log, in one jsdom file.
//
// Worker v1: with `worker_v1` off (no `workers` prop) the Activity tab's
// sub-agents view is exactly as before: titled Subagents, no Workers read, no
// "runtime sub-agent". On: titled Workers, the Workers read, the agent's
// Workers first and each runtime sub-agent saying what it is.
import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import AgentActivityLog from "../src/components/agent/AgentActivityLog";
import { AGENT_SCREEN_POLL_MS } from "../src/components/agent/useAgentScreen";
import { useAgentStore } from "../src/store/agentStore";
import type { TrajectoryLogEntry } from "../src/store/agentStore";

const fixture = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: fixture }));
vi.mock("../src/api/socket", () => ({ getSocket: () => ({ connected: true, on: () => {}, off: () => {} }) }));
vi.mock("../src/components/agent/AgentActivityOverview", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  default: () => null,
}));

const SUBAGENT_ROWS = [
  { timestamp: Date.parse("2026-11-23T10:00:00.000Z"), entry: { kind: "status", activity: "working", detail: "Explore", detailKind: "subagent_activity", subagent: { taskId: "t-1", parentToolUseId: "call-1", subagentType: "Explore", phase: "started" } } },
] as unknown as TrajectoryLogEntry[];

function mount(workers?: { parentHandle: string; canStop: boolean; computerOffline: boolean }) {
  useAgentStore.setState({ trajectoryLogs: { "agent-1": SUBAGENT_ROWS }, loadTrajectoryLog: (async () => {}) as never });
  const view = render(
    <TestIntlProvider>
      <AgentActivityLog agentId="agent-1" machineId="machine-1" hasSubagents {...(workers ? { workers } : {})} />
    </TestIntlProvider>,
  );
  fireEvent.click(screen.getByTestId("activity-view-subagents"));
  return view;
}

afterEach(() => {
  cleanup();
  fixture.get.mockReset();
  vi.useRealTimers();
});

test("flag off: titled Subagents, no Workers read, rows as before", () => {
  mount();
  expect(screen.getByTestId("activity-view-subagents").textContent).toBe("Subagents1");
  expect(screen.queryAllByTestId("workers-list").length).toBe(0);
  expect(screen.getAllByTestId("subagent-row")[0]!.textContent ?? "").not.toContain("runtime sub-agent");
  expect(fixture.get).not.toHaveBeenCalled();
});

test("flag on: titled Workers, counting both; the agent's Workers first, then each runtime sub-agent saying what it is", async () => {
  fixture.get.mockResolvedValue({ data: { status: "known", receivedAt: new Date().toISOString(), ageMs: 0, stale: false, workers: [
    { agentId: "agent-1", worker: "w1", object: "#eng:#7", objectKind: "task", since: new Date(Date.now() - 60_000).toISOString(), state: "running" },
  ] } });
  mount({ parentHandle: "tenny", canStop: true, computerOffline: false });
  await waitFor(() => expect(screen.getAllByTestId("worker-row").length).toBe(1));
  expect(screen.getByTestId("activity-view-subagents").textContent).toBe("Workers2");
  expect(fixture.get).toHaveBeenCalledWith("/agents/agent-1/workers");
  expect(screen.getAllByTestId("subagent-row")[0]!.textContent ?? "").toContain("runtime sub-agent · ");
  const list = screen.getByTestId("workers-list").textContent ?? "";
  expect(list.indexOf("w1")).toBeLessThan(list.indexOf("runtime sub-agent"));
});

test("flag on, the first read still out and no sub-agents: no empty state flashes before the rows", async () => {
  fixture.get.mockReturnValue(new Promise(() => {}));
  useAgentStore.setState({ trajectoryLogs: { "agent-1": [] }, loadTrajectoryLog: (async () => {}) as never });
  render(
    <TestIntlProvider>
      <AgentActivityLog agentId="agent-1" machineId="machine-1" hasSubagents workers={{ parentHandle: "tenny", canStop: true, computerOffline: false }} />
    </TestIntlProvider>,
  );
  fireEvent.click(screen.getByTestId("activity-view-subagents"));
  await waitFor(() => expect(fixture.get).toHaveBeenCalled());
  expect(screen.queryAllByText("No Workers right now").length).toBe(0);
});

// The Screen view (docs/contracts/agent-screen.md): offered beside Overview
// and Raw log only for an agent that draws a screen; it reads the agent's last
// screen on open and every 10 s while open and shown (pull only), and draws it
// as the Bottega desktop app does: the prompt by window as one bar, then one
// card per window in the model's order, its app, title and holding, its marks
// and cost, its lines with the mark where lines were cut; an off-screen window
// is a card with no lines; a card folds from its header.

const SCREEN = {
  step: 12, budget: 1_000, promptTokens: 1_400, capturedAt: "2026-12-01T02:00:00.000Z",
  windows: [
    { id: "r1", app: "raft", title: "#general", holding: "3 unread", onScreen: true, focused: true, changedAt: 12, tokens: 300, lines: ["alice: ship it", "bob: on it"] },
    // Off the screen, between two windows that are on it: drawn last.
    { id: "e1", app: "editor", title: "plan.md", holding: "ln 1-2/2", onScreen: false, focused: false, changedAt: 2, tokens: 0, lines: [] },
    { id: "n1", app: "notes", title: "notes", holding: "", onScreen: true, focused: false, changedAt: 4, tokens: 200, lines: ["- first", "- last"], cut: { at: 1, lines: 40 } },
  ],
};
const SCREEN_URL = "/agents/agent-1/screen";
const screenReads = () => fixture.get.mock.calls.filter(([url]) => url === SCREEN_URL).length;

function mountScreen(hasScreen: boolean) {
  useAgentStore.setState({ trajectoryLogs: { "agent-1": [] }, loadTrajectoryLog: (async () => {}) as never });
  return render(
    <TestIntlProvider>
      <AgentActivityLog agentId="agent-1" machineId="machine-1" hasScreen={hasScreen} />
    </TestIntlProvider>,
  );
}

test("Screen: offered only for an agent that draws a screen, and read only when opened", () => {
  mountScreen(false);
  expect(screen.queryAllByTestId("activity-view-screen").length).toBe(0);
  cleanup();
  fixture.get.mockResolvedValue({ data: { status: "none" } });
  mountScreen(true);
  expect(screen.getByTestId("activity-view-screen").textContent).toBe("Screen");
  expect(screenReads()).toBe(0);
});

test("Screen: drawn as the desktop app does: the bar, one card per window in order, its marks, cost and lines, the cut, the off-screen window; a card folds", async () => {
  fixture.get.mockResolvedValue({ data: { status: "known", screen: SCREEN, receivedAt: "2026-12-01T02:00:01.000Z" } });
  mountScreen(true);
  fireEvent.click(screen.getByTestId("activity-view-screen"));
  await waitFor(() => expect(screen.queryAllByTestId("agent-screen-window-r1").length).toBe(1));
  expect(screenReads()).toBeGreaterThan(0);
  expect(screen.getByTestId("agent-screen-summary").textContent).toMatch(/^Step 12 · 500 of 1,000 tokens · 2 windows/);
  expect(screen.getByTestId("agent-screen-summary").querySelector("time")?.getAttribute("dateTime")).toBe(SCREEN.capturedAt);
  expect(screen.queryByTestId("agent-screen-windows-left-out")).toBeNull();
  // The bar: a segment for each window in the prompt, named and costed.
  const segments = within(screen.getByTestId("agent-screen-meter")).getAllByRole("button").map((seg) => seg.getAttribute("aria-label"));
  expect(segments).toEqual(["raft · #general · ~300 tokens", "notes · ~200 tokens"]);
  // Cards in the model's order.
  expect(screen.getAllByTestId(/^agent-screen-window-/).map((card) => card.dataset.testid)).toEqual(["agent-screen-window-r1", "agent-screen-window-n1", "agent-screen-window-e1"]);
  const raft = screen.getByTestId("agent-screen-window-r1");
  expect(raft.textContent).toMatch(/raft#general3 unreadFocusedJust redrawn~300 tok/);
  expect(raft.textContent).toMatch(/alice: ship it\nbob: on it/);
  // A window named after its app is named once; the cut is marked where it was made.
  const notes = screen.getByTestId("agent-screen-window-n1");
  expect(notes.textContent).toBe("notes~200 tok- first⋮ 40 lines not shown: the screen is over 256 KB- last");
  expect(notes.dataset.fresh).toBeUndefined();
  // Off screen: named, said so, no lines.
  const editor = screen.getByTestId("agent-screen-window-e1");
  expect(editor.dataset.offscreen).toBe("true");
  expect(editor.textContent).toBe("editorplan.mdln 1-2/2Not in this step's prompt");
  // A card folds from its header and opens again.
  const header = within(raft).getByRole("button", { expanded: true });
  fireEvent.click(header);
  expect(raft.textContent).not.toMatch(/alice/);
  fireEvent.click(header);
  expect(raft.textContent).toMatch(/alice/);
});

test("Screen: windows past the 64 carried are counted in the summary", async () => {
  fixture.get.mockResolvedValue({ data: { status: "known", screen: { ...SCREEN, windowsLeftOut: 6 }, receivedAt: "2026-12-01T02:00:01.000Z" } });
  mountScreen(true);
  fireEvent.click(screen.getByTestId("activity-view-screen"));
  await waitFor(() => expect(screen.queryAllByTestId("agent-screen-windows-left-out").length).toBe(1));
  expect(screen.getByTestId("agent-screen-windows-left-out").textContent).toBe("6 more windows not shown: only the first 64 are carried");
});

test("Screen: no screen yet, then read again while open", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fixture.get.mockResolvedValue({ data: { status: "none" } });
  mountScreen(true);
  fireEvent.click(screen.getByTestId("activity-view-screen"));
  await waitFor(() => expect(screen.queryAllByText("No screen yet. It appears after the agent takes its next step.").length).toBe(1));
  fixture.get.mockResolvedValue({ data: { status: "known", screen: SCREEN, receivedAt: SCREEN.capturedAt } });
  await act(async () => { await vi.advanceTimersByTimeAsync(AGENT_SCREEN_POLL_MS); });
  await waitFor(() => expect(screen.queryAllByTestId("agent-screen-window-r1").length).toBe(1));
});

test("Screen: a reply in another shape (a server one release apart) is a failed read; the view stays up and draws the next good one", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fixture.get.mockResolvedValue({ data: { status: "known", text: "── chat ──", truncatedBytes: 0, capturedAt: SCREEN.capturedAt } });
  mountScreen(true);
  fireEvent.click(screen.getByTestId("activity-view-screen"));
  await waitFor(() => expect(screen.queryAllByText("Couldn't load the screen. It will try again shortly.").length).toBe(1));
  // The Activity view is still there around it.
  expect(screen.queryAllByTestId("activity-view-screen").length).toBe(1);
  fixture.get.mockResolvedValue({ data: { status: "known", screen: SCREEN, receivedAt: SCREEN.capturedAt } });
  await act(async () => { await vi.advanceTimersByTimeAsync(AGENT_SCREEN_POLL_MS); });
  await waitFor(() => expect(screen.queryAllByTestId("agent-screen-window-r1").length).toBe(1));
});

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  document.dispatchEvent(new window.Event("visibilitychange"));
}

test("Screen: the poll pauses while the page is hidden; showing it again reads at once and resumes", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fixture.get.mockResolvedValue({ data: { status: "none" } });
  try {
    mountScreen(true);
    fireEvent.click(screen.getByTestId("activity-view-screen"));
    await waitFor(() => expect(screenReads()).toBe(1));
    await act(async () => { setHidden(true); });
    await act(async () => { await vi.advanceTimersByTimeAsync(AGENT_SCREEN_POLL_MS * 3); });
    expect(screenReads()).toBe(1);
    await act(async () => { setHidden(false); });
    await waitFor(() => expect(screenReads()).toBe(2));
    await act(async () => { await vi.advanceTimersByTimeAsync(AGENT_SCREEN_POLL_MS); });
    await waitFor(() => expect(screenReads()).toBe(3));
  } finally {
    Reflect.deleteProperty(document, "hidden");
  }
});
