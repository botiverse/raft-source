// Worker observability, step 4 (docs/contracts/worker-events.md; Kirby's
// layout 2026-11-25): a live row's mark starts its second line, words and an
// icon (in a tool for how long, not a warning; a stall and a person waiting
// 2 minutes are warnings), never a Badge; "Recently ended" lists the launches
// of the last 7 days; a row (live or ended) pushes its timeline into the panel.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { TrajectoryEntry, WorkersReadRow } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import AgentActivityLog, { RawActivityLog } from "../src/components/agent/AgentActivityLog";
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
  return { status: "known", workers, readAtMs: NOW, receivedAtMs: NOW - 5_000, stale: false, nowMs: NOW, omitted: 0, markStopped: vi.fn(), refresh: vi.fn(async () => {}), ...overrides };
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

// What the daemon saw (PR 5, docs/contracts/worker-snapshot.md; Kirby's review): a live row's third line in the
// words of `raft worker list`, its first word capitalised, `last action` only between actions; its warning mark only
// past the Worker's own no-output threshold in a running turn (absent fields: nothing, never a warning); the
// timeline's `no_output` item; and in a live Worker's detail its Output (with what counts), Computer and Process.
const MIN = 60_000;
const OBS_NOW = Date.parse("2026-11-25T10:30:00.000Z");
const iso = (msAgo: number) => new Date(OBS_NOW - msAgo).toISOString();
/** A running turn, as a daemon with worker-observed-v1 sends it (threshold: the 20 min default). */
const running = (overrides: Partial<WorkersReadRow> = {}): WorkersReadRow => row({
  doing: "model",
  turnStartedAt: iso(28 * MIN),
  lastEventAt: iso(MIN),
  noOutputAfterMs: 20 * MIN,
  ...overrides,
});
const obsView = (workers: WorkersReadRow[], overrides: Partial<AgentWorkersView> = {}) => view(workers, { readAtMs: OBS_NOW, nowMs: OBS_NOW, ...overrides });

/** Each row's observed line (null: none) and whether it carries the warning mark. */
function observedLines() {
  return screen.getAllByTestId("worker-row").map((each) => {
    const line = each.querySelector("[data-testid='worker-observed']");
    return line ? { text: line.textContent, warning: line.querySelector("[data-testid='worker-mark'][data-tone='warning']") !== null } : null;
  });
}

test("observed: the row's line reads as `raft worker list`, first word capitalised: last output (just now under 2m; a post), then last action; no CPU or memory", () => {
  vi.setSystemTime(OBS_NOW);
  mountRows(obsView([
    running({ lastOutputAt: iso(24 * MIN), noOutputForMs: 24 * MIN, outputKind: "files", steps: [{ tool: "Bash", at: iso(MIN) }], cpuPct: 95 }),
    running({ worker: "w2", lastOutputAt: iso(MIN), noOutputForMs: MIN, outputKind: "commit", lastEventAt: iso(40_000), doing: "model", tool: "Bash" }),
    running({ worker: "w3", lastOutputAt: iso(3 * MIN), noOutputForMs: 3 * MIN, outputKind: "message", rssBytes: 1.4 * 1024 ** 3 }),
    running({ worker: "w4", lastOutputAt: iso(90 * MIN), noOutputForMs: 90 * MIN, outputKind: "task", turnStartedAt: undefined, doing: "idle", lastEventAt: iso(2 * 60 * MIN) }),
    running({ worker: "w5", steps: [{ tool: "Read", at: iso(MIN) }] }),
  ]));
  expect(observedLines()).toEqual([
    { text: "Last output 24m ago (files) · last action 1m ago (Bash)", warning: true },
    { text: "Last output just now (commit) · last action 40s ago (Bash)", warning: false },
    { text: "Last output 3m ago (post) · last action 1m ago", warning: false },
    { text: "Last output 1h 30m ago (task status) · last action 2h 0m ago", warning: false },
    { text: "Last action 1m ago (Read)", warning: false },
  ]);
});

test("observed: in a tool, no last action (the mark says \"In Bash for 12m\"); the output part stays", () => {
  vi.setSystemTime(OBS_NOW);
  mountRows(obsView([
    running({ doing: "tool", tool: "Bash", lastEventAt: iso(12 * MIN), inToolForMs: 12 * MIN, lastOutputAt: iso(MIN), noOutputForMs: MIN, outputKind: "commit" }),
    running({ worker: "w2", doing: "tool", tool: "Bash", lastEventAt: iso(12 * MIN), inToolForMs: 12 * MIN, cpuPct: 95 }),
  ]));
  expect(observedLines()).toEqual([{ text: "Last output just now (commit)", warning: false }, null]);
  // The mark rule is unchanged: in a tool, not a warning.
  expect(screen.getAllByTestId("worker-mark").map((mark) => [mark.textContent, mark.getAttribute("data-tone")])).toEqual([["In Bash for 12m", "default"], ["In Bash for 12m", "default"]]);
});

test("observed: `No output this turn` when its last output came before the running turn; the mark counts from the turn's start, as the notice does", () => {
  vi.setSystemTime(OBS_NOW);
  mountRows(obsView([
    // Output 30m ago, turn started 5m ago: 5m without output this turn, under the 20m threshold.
    running({ lastOutputAt: iso(30 * MIN), noOutputForMs: 30 * MIN, outputKind: "files", turnStartedAt: iso(5 * MIN) }),
    // Turn started 25m ago: past it.
    running({ worker: "w2", lastOutputAt: iso(30 * MIN), noOutputForMs: 30 * MIN, outputKind: "files", turnStartedAt: iso(25 * MIN) }),
  ]));
  expect(observedLines()).toEqual([
    { text: "No output this turn · last action 1m ago", warning: false },
    { text: "No output this turn · last action 1m ago", warning: true },
  ]);
});

test("observed: the mark only with both noOutputForMs and noOutputAfterMs, a threshold that is not off, and a running turn", () => {
  vi.setSystemTime(OBS_NOW);
  const past = { turnStartedAt: iso(50 * MIN), lastOutputAt: iso(45 * MIN), noOutputForMs: 45 * MIN, outputKind: "files" as const };
  mountRows(obsView([
    running({ ...past }),
    running({ worker: "w2", ...past, noOutputAfterMs: 0 }),
    running({ worker: "w3", ...past, noOutputAfterMs: undefined }),
    running({ worker: "w4", ...past, turnStartedAt: undefined, doing: "idle" }),
    running({ worker: "w5", ...past, noOutputAfterMs: 60 * MIN }),
    // No noOutputForMs (not worked out by the server): no output part at all.
    running({ worker: "w6", turnStartedAt: past.turnStartedAt, lastOutputAt: past.lastOutputAt, outputKind: "files" }),
  ]));
  expect(observedLines()).toEqual([
    { text: "Last output 45m ago (files) · last action 1m ago", warning: true },
    { text: "Last output 45m ago (files) · last action 1m ago", warning: false },
    { text: "Last output 45m ago (files) · last action 1m ago", warning: false },
    { text: "Last output 45m ago (files) · last action 1m ago", warning: false },
    { text: "Last output 45m ago (files) · last action 1m ago", warning: false },
    { text: "Last action 1m ago", warning: false },
  ]);
});

test("observed: absent means not observed: no line for an older daemon's row, no output part without lastOutputAt, nothing on stale rows", () => {
  vi.setSystemTime(OBS_NOW);
  mountRows(obsView([
    // An older daemon (or server): no observed field at all, so no line, not even "last action".
    row({ doing: "model", turnStartedAt: iso(50 * MIN), lastEventAt: iso(MIN) }),
    // A newer daemon that saw no output yet: never "no output", never a warning.
    running({ worker: "w2", turnStartedAt: iso(50 * MIN) }),
  ]));
  expect(observedLines()).toEqual([null, { text: "Last action 1m ago", warning: false }]);
  expect(screen.queryAllByTestId("worker-mark").length).toBe(0);
  cleanup();
  mountRows(obsView([running({ lastOutputAt: iso(45 * MIN), noOutputForMs: 45 * MIN, cpuPct: 90 })], { stale: true }));
  expect(observedLines()).toEqual([null]);
});

const NO_OUTPUT_TIMELINE = {
  launchId: "worker-w1-abc",
  events: [
    { seq: 1, kind: "turn_started", data: { turn: 1, inputs: [] }, occurredAt: "2026-11-25T10:00:00.000Z" },
    { seq: 2, kind: "no_output", data: { sinceAt: "2026-11-25T10:00:00.000Z", lastActionAt: "2026-11-25T10:23:30.000Z", doing: "tool", tool: "Bash" }, occurredAt: "2026-11-25T10:24:00.000Z" },
    { seq: 3, kind: "no_output", data: { sinceAt: "2026-11-25T10:04:00.000Z", doing: "model" }, occurredAt: "2026-11-25T10:29:00.000Z" },
  ],
};

function mountObservedDetail(live: WorkersReadRow | null, v: AgentWorkersView) {
  return render(
    <MemoryRouter>
      <TestIntlProvider>
        <WorkerTimelineDetail agentId="agent-1" open={{ launchId: "worker-w1-abc", worker: "w1", object: "#eng:#7" }} parentHandle="tenny" live={live} ended={null} view={v} canStop={false} computerOffline={false} onBack={() => {}} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

test("observed timeline: `no_output` is one warning item, with the open call's tool when it was in one; the parent was told", async () => {
  vi.setSystemTime(OBS_NOW);
  fixture.get.mockResolvedValue({ data: NO_OUTPUT_TIMELINE });
  mountObservedDetail(running(), obsView([]));
  await waitFor(() => expect(screen.getAllByTestId("worker-timeline-event").length).toBe(3));
  const items = screen.getAllByTestId("worker-timeline-event").filter((each) => each.getAttribute("data-kind") === "no_output");
  expect(items.map((each) => each.textContent)).toEqual([
    expect.stringContaining("No output for 24m"),
    expect.stringContaining("No output for 25m"),
  ]);
  expect(items[0]!.textContent).toContain("in Bash · @tenny was told");
  expect(items[1]!.textContent).not.toContain(" in ");
  expect(items[1]!.textContent).toContain("@tenny was told");
  expect(items.every((each) => each.querySelector(".text-warning-strong") !== null)).toBe(true);
});

test("observed detail: a live Worker's Computer (load and cores) and Process (CPU, memory) when the read gave them; none otherwise", async () => {
  vi.setSystemTime(OBS_NOW);
  fixture.get.mockResolvedValue({ data: NO_OUTPUT_TIMELINE });
  mountObservedDetail(running({ cpuPct: 95.4, rssBytes: 1.4 * 1024 ** 3 }), obsView([], { computer: { cores: 4, load1: 7.84 } }));
  await waitFor(() => expect(screen.getByTestId("worker-timeline-computer").textContent).toBe("load 7.8 on 4 cores"));
  expect(screen.getByTestId("worker-timeline-process").textContent).toBe("CPU 95% · 1.4 GB");
  cleanup();
  mountObservedDetail(running({ rssBytes: 300 * 1024 ** 2 }), obsView([], { computer: { cores: 1 } }));
  await waitFor(() => expect(screen.getByTestId("worker-timeline-computer").textContent).toBe("1 core"));
  expect(screen.getByTestId("worker-timeline-process").textContent).toBe("300 MB");
  cleanup();
  mountObservedDetail(running(), obsView([]));
  await waitFor(() => expect(screen.getAllByTestId("worker-timeline-event").length).toBe(3));
  expect(screen.queryByTestId("worker-timeline-computer")).toBeNull();
  expect(screen.queryByTestId("worker-timeline-process")).toBeNull();
  cleanup();
  mountObservedDetail(null, obsView([], { computer: { cores: 4, load1: 1 } }));
  await waitFor(() => expect(screen.getAllByTestId("worker-timeline-event").length).toBe(3));
  expect(screen.queryByTestId("worker-timeline-computer")).toBeNull();
  expect(screen.queryByTestId("worker-timeline-process")).toBeNull();
});

test("observed detail: Output names the last output as the row does, with what counts as output; none without it, nor on a stale read", async () => {
  vi.setSystemTime(OBS_NOW);
  fixture.get.mockResolvedValue({ data: NO_OUTPUT_TIMELINE });
  mountObservedDetail(running({ lastOutputAt: iso(24 * MIN), noOutputForMs: 24 * MIN, outputKind: "files" }), obsView([]));
  await waitFor(() => expect(screen.getAllByTestId("worker-timeline-event").length).toBe(3));
  const output = screen.getByTestId("worker-timeline-output");
  expect(output.parentElement?.textContent?.startsWith("Output")).toBe(true);
  expect(output.textContent).toBe("Last output 24m ago (files)A commit, a file change, a post or a task status change; the Worker's own progress line doesn't count.");
  expect(screen.getByTestId("worker-timeline-output-note").textContent).toBe("A commit, a file change, a post or a task status change; the Worker's own progress line doesn't count.");
  cleanup();
  mountObservedDetail(running(), obsView([]));
  await waitFor(() => expect(screen.getAllByTestId("worker-timeline-event").length).toBe(3));
  expect(screen.queryByTestId("worker-timeline-output")).toBeNull();
  cleanup();
  mountObservedDetail(running({ lastOutputAt: iso(24 * MIN), noOutputForMs: 24 * MIN }), obsView([], { stale: true }));
  await waitFor(() => expect(screen.getAllByTestId("worker-timeline-event").length).toBe(3));
  expect(screen.queryByTestId("worker-timeline-output")).toBeNull();
});

test("#31 timeline: a delivery is titled as one, a report kind this page does not know is a neutral \"Reported to\" (never out of scope), and neither shows its text", async () => {
  fixture.get.mockResolvedValue({ data: { launchId: "worker-w1-old", events: [
    { seq: 1, kind: "reported", data: { reportKind: "delivered", text: "agent/secret-branch @ 3f9c2ab ready" }, occurredAt: "2026-11-25T08:01:00.000Z" },
    { seq: 2, kind: "reported", data: { reportKind: "handed_over", text: "a newer daemon's kind" }, occurredAt: "2026-11-25T08:02:00.000Z" },
    { seq: 3, kind: "reported", data: { reportKind: "out_of_scope" }, occurredAt: "2026-11-25T08:03:00.000Z" },
  ] } });
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <WorkerTimelineDetail agentId="agent-1" open={{ launchId: "worker-w1-old", worker: "w1", object: "#eng:#7" }} parentHandle="tenny" live={null} ended={null} view={view([])} canStop={false} computerOffline={false} onBack={() => {}} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const texts = () => screen.getAllByTestId("worker-timeline-event").map((each) => each.textContent ?? "");
  await waitFor(() => expect(texts().length).toBe(3));
  const lines = texts();
  expect(lines[0]).toContain("Delivered something to @tenny");
  expect(lines[1]).toContain("Reported to @tenny");
  expect(lines[1]).not.toContain("out of scope");
  expect(lines[2]).toContain("Told @tenny this is out of scope");
  expect(lines.join("\n")).not.toContain("secret-branch");
  expect(lines.join("\n")).not.toContain("a newer daemon's kind");
});

test("#39 timeline: a heads_up is titled as one and never shows its text", async () => {
  fixture.get.mockResolvedValue({ data: { launchId: "worker-w1-old", events: [
    { seq: 1, kind: "reported", data: { reportKind: "heads_up", text: "main broken at agent/secret-branch" }, occurredAt: "2026-11-25T08:01:00.000Z" },
  ] } });
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <WorkerTimelineDetail agentId="agent-1" open={{ launchId: "worker-w1-old", worker: "w1", object: "#eng:#7" }} parentHandle="tenny" live={null} ended={null} view={view([])} canStop={false} computerOffline={false} onBack={() => {}} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const texts = () => screen.getAllByTestId("worker-timeline-event").map((each) => each.textContent ?? "");
  await waitFor(() => expect(texts().length).toBe(1));
  expect(texts()[0]).toContain("Gave @tenny a heads-up");
  expect(texts()[0]).not.toContain("Reported to");
  expect(texts()[0]).not.toContain("secret-branch");
});

// artin 12-08: a delivery hold beginning and ending shows in the agent's
// activity log (Raw log): the server writes a `system` row carrying
// `deliveryHold`; the web says it in the reader's language and time, with the
// end as of the row. A reader without the field shows the row's English.
const HOLD_AT = Date.parse("2026-12-07T14:14:00.000Z");
const HOLD_UNTIL = Date.parse("2026-12-14T14:14:00.000Z");

function mountRawLog(entries: TrajectoryEntry[]) {
  useAgentStore.setState({
    agents: [{ id: "agent-1", runtime: "claude", model: "sonnet" } as never],
    trajectoryLogs: { "agent-1": entries.map((entry, index) => ({ timestamp: HOLD_AT + index * 60_000, entry })) },
    loadTrajectoryLog: async () => {},
  } as never);
  render(<MemoryRouter><TestIntlProvider><RawActivityLog agentId="agent-1" /></TestIntlProvider></MemoryRouter>);
}

test("delivery hold rows: Paused with why and until when, then Resumed", () => {
  try {
    mountRawLog([
      {
        kind: "system",
        title: "Paused",
        text: "Claude Code Fable usage limit reached, until 2026-12-14 14:14 UTC",
        deliveryHold: { state: "held", hold: { reason: "provider_limit", detail: "quota_exhausted", untilMs: HOLD_UNTIL, since: HOLD_AT, model: "Fable", window: "seven_day", resetsAtMs: HOLD_UNTIL } },
      },
      { kind: "system", title: "Resumed", text: "Messages are delivered again", deliveryHold: { state: "released" } },
    ]);
    const log = screen.getByRole("region").textContent ?? "";
    expect(log).toMatch(/Paused.*Claude Code Fable weekly limit, resets .*Resumed.*Messages are delivered again/);
  } finally {
    cleanup();
    useAgentStore.setState(useAgentStore.getInitialState(), true);
  }
});

test("delivery hold rows: a row whose hold does not read as one shows its own words", () => {
  try {
    mountRawLog([{ kind: "system", title: "Paused", text: "Claude Code usage limit reached", deliveryHold: { state: "held", hold: { reason: "maintenance" } } as never }]);
    expect(screen.getByRole("region").textContent).toContain("Claude Code usage limit reached");
  } finally {
    cleanup();
    useAgentStore.setState(useAgentStore.getInitialState(), true);
  }
});
