// Worker observability, step 4 (docs/contracts/worker-events.md; Kirby's
// layout 2026-11-25): a live row's mark starts its second line, words and an
// icon (in a tool for how long, not a warning; a stall and a person waiting
// 2 minutes are warnings), never a Badge; "Recently ended" lists the launches
// of the last 7 days; a row (live or ended) pushes its timeline into the panel.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { WorkersReadRow } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import AgentActivityLog from "../src/components/agent/AgentActivityLog";
import { AgentWorkersGroup } from "../src/components/agent/AgentWorkerRows";
import { WorkerTimelineDetail } from "../src/components/agent/AgentWorkerTimeline";
import type { AgentWorkersView } from "../src/components/agent/agentWorkers";
import { useAgentStore } from "../src/store/agentStore";

const fixture = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: fixture }));
vi.mock("../src/api/socket", () => ({ getSocket: () => ({ connected: true, on: () => {}, off: () => {} }) }));
vi.mock("../src/components/agent/AgentActivityOverview", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  default: () => null,
}));

const NOW = Date.parse("2026-11-25T10:12:00.000Z");
const row = (overrides: Partial<WorkersReadRow> = {}): WorkersReadRow => ({
  agentId: "agent-1",
  worker: "w1",
  object: "#eng:#7",
  objectKind: "task",
  since: "2026-11-25T10:00:00.000Z",
  state: "running",
  launchId: "worker-w1-abc",
  ...overrides,
});

function view(workers: WorkersReadRow[], overrides: Partial<AgentWorkersView> = {}): AgentWorkersView {
  return { status: "known", workers, readAtMs: NOW, receivedAtMs: NOW - 5_000, stale: false, nowMs: NOW, markStopped: vi.fn(), refresh: vi.fn(async () => {}), ...overrides };
}

function mountRows(v: AgentWorkersView) {
  return render(
    <TestIntlProvider>
      <AgentWorkersGroup agentId="agent-1" parentHandle="tenny" view={v} canStop={false} computerOffline={false} />
    </TestIntlProvider>,
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  fixture.get.mockReset();
});

test("live rows: a mark starts the second line: in a tool (no warning), stalled (warning), a person waiting 2m+ (warning; named by waitingFrom, else Someone)", () => {
  mountRows(view([
    row({ doing: "tool", tool: "Bash", lastEventAt: "2026-11-25T09:59:00.000Z", inToolForMs: 12 * 60_000, model: "claude-opus-5-5" }),
    row({ worker: "w2", launchId: "worker-w2-abc", doing: "model", lastEventAt: "2026-11-25T09:58:00.000Z", stalled: true }),
    row({ worker: "w3", launchId: "worker-w3-abc", doing: "model", lastEventAt: "2026-11-25T10:11:00.000Z", oldestWaitingAt: "2026-11-25T10:09:00.000Z", waitingFrom: "alice" }),
    row({ worker: "w4", launchId: "worker-w4-abc", doing: "model", lastEventAt: "2026-11-25T10:11:00.000Z", oldestWaitingAt: "2026-11-25T10:11:00.000Z" }),
  ]));
  const rows = screen.getAllByTestId("worker-row").map((each) => each.textContent ?? "");
  expect(rows).toEqual([
    "w1In Bash for 12m · #eng:#7 · claude-opus-5-5 · 12m 0s",
    "w2No activity for 14m · #eng:#7 · 12m 0s",
    "w3@alice waiting 3m · #eng:#7 · 12m 0s",
    "w4Someone waiting 1m · #eng:#7 · 12m 0s",
  ]);
  expect(screen.getAllByTestId("worker-mark").map((mark) => mark.getAttribute("data-tone"))).toEqual(["default", "warning", "warning", "default"]);
});

test("stale rows carry no mark", () => {
  mountRows(view([row({ doing: "model", lastEventAt: "2026-11-25T09:58:00.000Z", stalled: true })], { stale: true }));
  expect(screen.queryAllByTestId("worker-mark").length).toBe(0);
});

const RECENT = {
  workers: [
    { launchId: "worker-w2-run", worker: "w2", object: "#eng:#9", objectKind: "task", startedAt: "2026-11-25T09:00:00.000Z", endedAt: null, reason: null, handedBack: null },
    { launchId: "worker-w1-old", worker: "w1", object: "#eng:#7", objectKind: "task", startedAt: "2026-11-25T08:00:00.000Z", endedAt: "2026-11-25T08:47:00.000Z", reason: "done", handedBack: 1, noteFirstLine: "PR opened, waiting on @warden." },
    { launchId: "worker-w3-old", worker: "w3", object: "#ops:5be3e1aa", objectKind: "thread", startedAt: "2026-11-24T08:00:00.000Z", endedAt: "2026-11-24T09:00:00.000Z", reason: "expired", handedBack: 0 },
    { launchId: "worker-w6-old", worker: "w6", object: "#eng:#4", objectKind: "task", startedAt: "2026-11-23T08:00:00.000Z", endedAt: "2026-11-23T08:31:00.000Z", reason: "waiting_on", handedBack: 0, waitingOn: "warden" },
  ],
};
const TIMELINE = {
  launchId: "worker-w1-old",
  events: [
    { seq: 1, kind: "handed_out", data: { object: "#eng:#7", objectKind: "task" }, occurredAt: "2026-11-25T08:00:00.000Z" },
    { seq: 2, kind: "delivered", data: { messageId: "msg11111-aaaa", sender: "human", via: "new_turn" }, occurredAt: "2026-11-25T08:00:01.000Z" },
    { seq: 3, kind: "turn_started", data: { turn: 1, inputs: ["msg11111-aaaa"] }, occurredAt: "2026-11-25T08:00:02.000Z" },
    { seq: 4, kind: "turn_ended", data: { turn: 1, outcome: "completed", durationMs: 5 * 60_000, toolCalls: 7, sent: ["msg22222-bbbb"], tokens: { input: 1000, output: 234 } }, occurredAt: "2026-11-25T08:05:00.000Z" },
    { seq: 5, kind: "turn_started", data: { turn: 2, inputs: [] }, occurredAt: "2026-11-25T08:06:00.000Z" },
    { seq: 6, kind: "quiet", data: { doing: "model", quietSinceAt: "2026-11-25T08:10:00.000Z" }, occurredAt: "2026-11-25T08:20:00.000Z" },
    { seq: 7, kind: "reported", data: { reportKind: "needs_parent" }, occurredAt: "2026-11-25T08:21:00.000Z" },
    { seq: 8, kind: "ended", data: { reason: "done", handedBack: 1, durationMs: 47 * 60_000, note: "PR opened." }, occurredAt: "2026-11-25T08:47:00.000Z" },
  ],
};

function mountPanel({ canStop = false }: { canStop?: boolean } = {}) {
  useAgentStore.setState({ trajectoryLogs: { "agent-1": [] }, loadTrajectoryLog: (async () => {}) as never });
  fixture.get.mockImplementation(async (url: string) => {
    if (url === "/agents/agent-1/workers") return { data: { status: "known", receivedAt: new Date(NOW).toISOString(), ageMs: 0, stale: false, digest: "d", workers: [row({ worker: "w2", launchId: "worker-w2-run", object: "#eng:#9" })] } };
    if (url === "/agents/agent-1/workers/recent") return { data: RECENT };
    if (url === "/agents/agent-1/workers/worker-w1-old/timeline" || url === "/agents/agent-1/workers/worker-w2-run/timeline") return { data: TIMELINE };
    throw new Error(`unexpected ${url}`);
  });
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <AgentActivityLog agentId="agent-1" machineId="machine-1" hasSubagents workers={{ parentHandle: "tenny", canStop, computerOffline: false }} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByTestId("activity-view-subagents"));
}

test("Recently ended: one row per ended launch (a running one stays out), its object, reason (with waitingOn when the read has it), time and hand-backs", async () => {
  mountPanel();
  await waitFor(() => expect(screen.getAllByTestId("worker-recent-row").length).toBe(3));
  expect(fixture.get).toHaveBeenCalledWith("/agents/agent-1/workers/recent", { params: { days: 7 } });
  expect(screen.getByText("Recently ended").textContent).toBe("Recently ended");
  expect(screen.getByText("Workers that ended in the last 7 days.").textContent).toBe("Workers that ended in the last 7 days.");
  const rows = screen.getAllByTestId("worker-recent-row").map((each) => each.textContent ?? "");
  expect(rows[0]).toBe("w11h#eng:#7 · finished · ran 47m · 1 handed back");
  expect(rows[1]).toMatch(/^w3.*#ops:5be3e1aa · expired · ran 1h 0m$/u);
  expect(rows[2]).toMatch(/^w6.*#eng:#4 · paused, waiting on @warden · ran 31m$/u);
});

test("a recent row pushes its timeline into the panel: header, facts, events in order (one per turn), View message links; Back returns", async () => {
  mountPanel();
  await waitFor(() => expect(screen.getAllByTestId("worker-recent-row").length).toBe(3));
  fireEvent.click(screen.getAllByTestId("worker-recent-row")[0]!);
  await waitFor(() => expect(screen.getAllByTestId("worker-timeline-event").length).toBe(6));
  expect(fixture.get).toHaveBeenCalledWith("/agents/agent-1/workers/worker-w1-old/timeline");
  expect(screen.getByTestId("worker-timeline-state").textContent).toBe("Completed");
  expect(screen.queryAllByTestId("worker-stop").length).toBe(0);
  const events = screen.getAllByTestId("worker-timeline-event");
  expect(events.map((each) => each.getAttribute("data-kind"))).toEqual(["handed_out", "delivered", "turn_ended", "turn_started", "quiet", "ended"]);
  const text = events.map((each) => each.textContent ?? "");
  expect(text[0]).toContain("Handed out by @tenny");
  expect(text[1]).toContain("Got a message from a person");
  expect(text[1]).toContain("started a new turn · View message");
  expect(text[2]).toContain("Turn 1 · 5m 0s · 7 tool calls");
  expect(text[2]).toContain("1 message sent · 1.2K tokens");
  expect(text[3]).toContain("Turn 2 · running");
  expect(text[4]).toContain("No activity for 10m");
  expect(text[4]).toContain("in the model");
  expect(text[5]).toContain("Finished · ran 47m");
  expect(text[5]).toContain("PR opened. · 1 handed back");
  expect(screen.getAllByTestId("worker-timeline-message").map((each) => each.getAttribute("data-message-id"))).toEqual(["msg11111-aaaa"]);
  expect(screen.getByText("Kept for 7 days. Message text and tool input and output are never recorded; the Worker's progress lines and ending note are.")).toBeTruthy();
  fireEvent.click(screen.getByTestId("worker-timeline-back"));
  await waitFor(() => expect(screen.getAllByTestId("worker-recent-row").length).toBe(3));
});

test("a live row opens its timeline too (the row, not its Stop), with its state and Stop in the header", async () => {
  mountPanel({ canStop: true });
  await waitFor(() => expect(screen.getAllByTestId("worker-row-open").length).toBe(1));
  fireEvent.click(screen.getByTestId("worker-stop"));
  expect(screen.queryAllByTestId("worker-timeline").length).toBe(0);
  fireEvent.click(screen.getByTestId("worker-row-open"));
  await waitFor(() => expect(screen.getByTestId("worker-timeline")).toBeTruthy());
  expect(fixture.get).toHaveBeenCalledWith("/agents/agent-1/workers/worker-w2-run/timeline");
  expect(screen.getByTestId("worker-timeline-state").textContent).toBe("Working");
  expect(screen.getAllByTestId("worker-stop").length).toBe(1);
});

test("a timeline the reader can't open (404) says so", async () => {
  mountPanel();
  fixture.get.mockImplementation(async (url: string) => {
    if (url === "/agents/agent-1/workers") return { data: { status: "known", receivedAt: new Date(NOW).toISOString(), ageMs: 0, stale: false, digest: "d", workers: [] } };
    if (url === "/agents/agent-1/workers/recent") return { data: RECENT };
    throw Object.assign(new Error("404"), { response: { status: 404 } });
  });
  await waitFor(() => expect(screen.getAllByTestId("worker-recent-row").length).toBe(3));
  fireEvent.click(screen.getAllByTestId("worker-recent-row")[0]!);
  await waitFor(() => expect(screen.getByText("Can't open this Worker's timeline")).toBeTruthy());
});

test("an open timeline is read again when its live row moves on, and says Ended (then why) once the row goes", async () => {
  fixture.get.mockResolvedValue({ data: TIMELINE });
  const open = { launchId: "worker-w1-old", worker: "w1", object: "#eng:#7" };
  const detail = (props: { live: WorkersReadRow | null; ended: (typeof RECENT.workers)[number] | null; refreshKey: string }) => (
    <MemoryRouter>
      <TestIntlProvider>
        <WorkerTimelineDetail agentId="agent-1" open={open} parentHandle="tenny" view={view([])} canStop={false} computerOffline={false} onBack={() => {}} {...props} />
      </TestIntlProvider>
    </MemoryRouter>
  );
  const liveRow = row({ launchId: "worker-w1-old", lastEventAt: "2026-11-25T10:10:00.000Z" });
  const rendered = render(detail({ live: liveRow, ended: null, refreshKey: "a" }));
  await waitFor(() => expect(fixture.get).toHaveBeenCalledTimes(1));
  expect(screen.getByTestId("worker-timeline-state").textContent).toBe("Working");
  rendered.rerender(detail({ live: { ...liveRow, lastEventAt: "2026-11-25T10:11:00.000Z" }, ended: null, refreshKey: "b" }));
  await waitFor(() => expect(fixture.get).toHaveBeenCalledTimes(2));
  // The live row went; its end isn't read yet: "Ended", not "Working" (the timeline's own `ended` event is not counted on).
  fixture.get.mockResolvedValue({ data: { ...TIMELINE, events: TIMELINE.events.filter((event) => event.kind !== "ended") } });
  rendered.rerender(detail({ live: null, ended: null, refreshKey: "ended:pending" }));
  await waitFor(() => expect(fixture.get).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(screen.getByTestId("worker-timeline-state").textContent).toBe("Ended"));
  rendered.rerender(detail({ live: null, ended: { ...RECENT.workers[1]!, launchId: "worker-w1-old", reason: "stopped_by_person" }, refreshKey: "ended:2026-11-25T08:47:00.000Z" }));
  await waitFor(() => expect(screen.getByTestId("worker-timeline-state").textContent).toBe("Stopped"));
  expect(fixture.get).toHaveBeenCalledTimes(4);
});

test("timeline wording: a system notice, a reaction, the channel left, out of scope, paused or stopped at the end", async () => {
  const events = (end: Record<string, unknown>) => ({ launchId: "worker-w1-old", events: [
    { seq: 1, kind: "delivered", data: { messageId: "msg33333-cccc", sender: "system", via: "steered" }, occurredAt: "2026-11-25T08:00:01.000Z" },
    { seq: 2, kind: "delivered", data: { messageId: "msg44444-dddd", sender: "agent", via: "queued" }, occurredAt: "2026-11-25T08:00:02.000Z" },
    { seq: 3, kind: "reported", data: { reportKind: "out_of_scope" }, occurredAt: "2026-11-25T08:01:00.000Z" },
    { seq: 4, kind: "human_settled", data: { messageId: "msg33333-cccc", by: "parent", how: "reacted", waitedMs: 5 * 60_000 }, occurredAt: "2026-11-25T08:05:00.000Z" },
    { seq: 5, kind: "human_settled", data: { messageId: "msg44444-dddd", by: "worker", how: "replied", waitedMs: 3 * 60_000 }, occurredAt: "2026-11-25T08:06:00.000Z" },
    { seq: 6, kind: "human_settled", data: { messageId: "msg44444-dddd", by: null, how: "agent_left", waitedMs: 7 * 60_000 }, occurredAt: "2026-11-25T08:07:00.000Z" },
    { seq: 7, kind: "ended", data: { handedBack: 0, durationMs: 31 * 60_000, ...end }, occurredAt: "2026-11-25T08:31:00.000Z" },
  ] });
  const open = { launchId: "worker-w1-old", worker: "w1", object: "#eng:#7" };
  const mountDetail = () => render(
    <MemoryRouter>
      <TestIntlProvider>
        <WorkerTimelineDetail agentId="agent-1" open={open} parentHandle="tenny" live={null} ended={null} view={view([])} canStop={false} computerOffline={false} onBack={() => {}} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const texts = () => screen.getAllByTestId("worker-timeline-event").map((each) => each.textContent ?? "");
  fixture.get.mockResolvedValue({ data: events({ reason: "waiting_on", waitingOn: "warden" }) });
  mountDetail();
  await waitFor(() => expect(texts().length).toBe(7));
  const lines = texts();
  expect(lines[0]).toContain("Got a system notice");
  expect(lines[0]).toContain("added to the running turn · View message");
  expect(lines[1]).toContain("Got a message from an agent");
  expect(lines[1]).toContain("queued · View message");
  expect(lines[2]).toContain("Told @tenny this is out of scope");
  expect(lines[3]).toContain("@tenny reacted after 5m");
  expect(lines[4]).toContain("w1 answered after 3m");
  expect(lines[5]).toContain("@tenny left the channel after 7m");
  expect(lines[6]).toContain("Paused, waiting on @warden · ran 31m");
  cleanup();
  fixture.get.mockResolvedValue({ data: events({ reason: "waiting_on" }) });
  mountDetail();
  await waitFor(() => expect(texts()[6]).toContain("Paused, waiting on someone else · ran 31m"));
  cleanup();
  fixture.get.mockResolvedValue({ data: events({ reason: "expired" }) });
  mountDetail();
  await waitFor(() => expect(texts()[6]).toContain("Stopped (expired) · ran 31m"));
});
