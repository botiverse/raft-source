// Worker v1 (docs/contracts/worker-snapshot.md): the agent's Workers at the top
// of its Workers panel. One line of facts per Worker as Sage worded them; Stop
// only with runtime control, after a confirmation, through
// POST /agents/:id/workers/:worker/stop; disabled with its reason when the
// Computer is offline or the rows are stale; stale rows say how old they are;
// an unknown snapshot says it can't see them.
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { WorkersSnapshotRow } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { AgentWorkersGroup } from "../src/components/agent/AgentWorkerRows";
import { stopWorkerWithFeedback } from "../src/components/agent/agentWorkers";
import type { AgentWorkersView } from "../src/components/agent/agentWorkers";

const fixture = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: fixture }));
const toasts = vi.hoisted(() => [] as Array<{ title: string; actionProps?: { onClick: () => void } }>);
vi.mock("../src/components/toastBridge", () => ({ showToast: (toast: { title: string; actionProps?: { onClick: () => void } }) => { toasts.push(toast); } }));

const NOW = Date.parse("2026-11-23T10:12:00.000Z");
const row = (overrides: Partial<WorkersSnapshotRow> = {}): WorkersSnapshotRow => ({
  agentId: "agent-1",
  worker: "w1",
  object: "#eng:#7",
  objectKind: "task",
  model: "claude-opus-5-5",
  rule: "task conversations always go out",
  since: "2026-11-23T10:00:00.000Z",
  state: "running",
  progress: { text: "@bob moved the window to Sunday.", at: "2026-11-23T10:08:00.000Z" },
  ...overrides,
});

function view(overrides: Partial<AgentWorkersView> = {}): AgentWorkersView {
  return { status: "known", workers: [row()], receivedAtMs: NOW - 5_000, stale: false, nowMs: NOW, omitted: 0, markStopped: vi.fn(), refresh: vi.fn(async () => {}), ...overrides };
}

function mount(v: AgentWorkersView, options: { canStop?: boolean; computerOffline?: boolean } = {}) {
  return render(
    <TestIntlProvider>
      <AgentWorkersGroup agentId="agent-1" parentHandle="tenny" view={v} canStop={options.canStop ?? true} computerOffline={options.computerOffline ?? false} />
    </TestIntlProvider>,
  );
}

afterEach(() => {
  cleanup();
  fixture.get.mockReset();
  fixture.post.mockReset();
  toasts.length = 0;
});

test("a Worker's row: its name, then object · model · how long · its latest progress line (never its rule); parts it has none of are left out", () => {
  mount(view({ workers: [row(), row({ worker: "w2", object: "#ops:5be3e1aa", objectKind: "thread", model: null, rule: null, progress: null, state: "starting" })] }));
  const rows = screen.getAllByTestId("worker-row");
  expect(rows.map((each) => each.textContent)).toEqual([
    "w1#eng:#7 · claude-opus-5-5 · 12m 0s · progress 4 minutes ago: @bob moved the window to Sunday.Stop",
    "w2#ops:5be3e1aa · startingStop",
  ]);
  expect(screen.getByText("Workers").textContent).toBe("Workers");
  expect(screen.queryAllByText(/rule:/).length).toBe(0);
});

test("#40: a Worker's label follows its id, muted (`w3 · reviewer`); none without one, and never a value that reads as an id", () => {
  mount(view({ workers: [row({ worker: "w3", label: "reviewer" }), row({ worker: "w4" }), row({ worker: "w5", label: "w9" })] }));
  const rows = screen.getAllByTestId("worker-row");
  expect(rows[0]!.textContent).toBe("w3 · reviewer#eng:#7 · claude-opus-5-5 · 12m 0s · progress 4 minutes ago: @bob moved the window to Sunday.Stop");
  const label = screen.getByTestId("worker-row-label");
  expect(label.textContent).toBe(" · reviewer");
  expect(label.getAttribute("class")).toContain("text-foreground-hint");
  expect(rows[1]!.textContent?.startsWith("w4#eng:#7")).toBe(true);
  expect(rows[2]!.textContent?.startsWith("w5#eng:#7")).toBe(true);
  expect(screen.getAllByTestId("worker-row-label").length).toBe(1);
  // Display only: Stop still names the Worker by its id.
  expect(screen.getByRole("button", { name: "Stop w3" })).toBeTruthy();
});

test("a progress line under a minute old says just now; hours old says hours", () => {
  mount(view({ workers: [row({ progress: { text: "Posted the plan.", at: "2026-11-23T10:11:40.000Z" } }), row({ worker: "w2", progress: { text: "Waiting on @bob.", at: "2026-11-23T07:10:00.000Z" } })] }));
  const rows = screen.getAllByTestId("worker-row").map((each) => each.textContent ?? "");
  expect(rows[0]).toContain("progress just now: Posted the plan.");
  expect(rows[1]).toContain("progress 3 hours ago: Waiting on @bob.");
});

test("Stop: confirmed first, then sent; the row goes once it went through", async () => {
  const v = view();
  fixture.post.mockResolvedValue({ data: { outcome: "stopped" } });
  mount(v);
  fireEvent.click(screen.getByTestId("worker-stop"));
  expect(screen.getByText("Stop w1?").textContent).toBe("Stop w1?");
  expect(screen.getByText("#eng:#7 goes back to @tenny.").textContent).toBe("#eng:#7 goes back to @tenny.");
  expect(fixture.post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("worker-stop-confirm"));
  await waitFor(() => expect(v.markStopped).toHaveBeenCalledWith("w1"));
  expect(fixture.post).toHaveBeenCalledWith("/agents/agent-1/workers/w1/stop");
});

test("no runtime control: no Stop; offline or stale: Stop disabled with its reason, and stale rows say how old they are", () => {
  mount(view(), { canStop: false });
  expect(screen.queryAllByTestId("worker-stop").length).toBe(0);
  cleanup();
  mount(view(), { computerOffline: true });
  expect((screen.getByTestId("worker-stop") as HTMLButtonElement).getAttribute("aria-disabled") ?? (screen.getByTestId("worker-stop") as HTMLButtonElement).disabled.toString()).toMatch(/true/);
  cleanup();
  mount(view({ stale: true, receivedAtMs: NOW - 3 * 60_000 }));
  expect(screen.getByTestId("workers-stale").textContent).toBe("Last seen 3 minutes ago");
  expect((screen.getByTestId("worker-stop") as HTMLButtonElement).getAttribute("aria-disabled") ?? (screen.getByTestId("worker-stop") as HTMLButtonElement).disabled.toString()).toMatch(/true/);
});

test("unknown: it says it can't see them; loading or none: nothing", () => {
  mount(view({ status: "unknown", workers: [], receivedAtMs: null }));
  expect(screen.getByTestId("workers-unknown").textContent).toBe("Can't see this agent's Workers right now.");
  cleanup();
  const loading = mount(view({ status: "loading", workers: [] }));
  expect(loading.container.textContent).toBe("");
  cleanup();
  const none = mount(view({ workers: [] }));
  expect(none.container.textContent).toBe("");
});

test("#38: Workers the server's caps dropped are counted in the heading and named in one muted line; an agent that lost all of them says so, never nothing", () => {
  mount(view({ workers: [row(), row({ worker: "w2" })], omitted: 3 }));
  expect(screen.getByTestId("workers-omitted").textContent).toBe("3 more not shown");
  expect(screen.getByText("5").textContent).toBe("5");
  cleanup();
  const all = mount(view({ workers: [], omitted: 7 }));
  expect(screen.getByTestId("workers-omitted").textContent).toBe("7 more not shown");
  expect(all.container.textContent).toContain("Workers");
  cleanup();
  mount(view());
  expect(screen.queryAllByTestId("workers-omitted").length).toBe(0);
});

test("a failed Stop's Retry that goes through hides the row too (onStopped), and its toast says so", async () => {
  const onStopped = vi.fn();
  const formatMessage = ((descriptor: { id: string }, values?: Record<string, string>) => `${descriptor.id}${values ? ` ${JSON.stringify(values)}` : ""}`) as never;
  fixture.post.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce({ data: { outcome: "stopped" } });
  expect(await stopWorkerWithFeedback({ agentId: "agent-1", worker: "w1", object: "#eng:#7", parentHandle: "tenny", onStopped }, formatMessage)).toBe(false);
  expect(onStopped).not.toHaveBeenCalled();
  expect(toasts[0]!.title).toContain("activity.workers.stop.failed");
  toasts[0]!.actionProps!.onClick();
  await waitFor(() => expect(onStopped).toHaveBeenCalledWith("w1"));
  expect(toasts[1]!.title).toContain("activity.workers.stop.stopped");
});
