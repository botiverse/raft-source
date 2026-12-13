// #22 part 5 (docs/contracts/worker-holdings.md): a Worker holding several
// conversations. Its live row lists every full one, then where it may only
// post; the timeline shows a delegate (full or post-only) and an undelegate
// with the conversation. A row of today's daemons (no list) reads as before.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { WorkersReadRow } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { AgentWorkersGroup } from "../src/components/agent/AgentWorkerRows";
import { WorkerTimelineDetail } from "../src/components/agent/AgentWorkerTimeline";
import type { AgentWorkersView } from "../src/components/agent/agentWorkers";

const fixture = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("../src/api/client", () => ({ default: fixture }));
vi.mock("../src/api/socket", () => ({ getSocket: () => ({ connected: true, on: () => {}, off: () => {} }) }));

const NOW = Date.parse("2026-11-27T10:12:00.000Z");
const row = (overrides: Partial<WorkersReadRow> = {}): WorkersReadRow => ({
  agentId: "agent-1", worker: "w1", object: "#eng:#7", objectKind: "task", since: "2026-11-27T10:00:00.000Z", state: "running", launchId: "worker-w1-abc", ...overrides,
});
const view = (workers: WorkersReadRow[]): AgentWorkersView => ({ status: "known", workers, readAtMs: NOW, receivedAtMs: NOW - 5_000, stale: false, nowMs: NOW, omitted: 0, markStopped: vi.fn(), refresh: vi.fn(async () => {}) });

const OPEN = { launchId: "worker-w1-abc", worker: "w1", object: "#eng:#7" };
const OPEN_NOTHING = { launchId: "worker-w3-abc", worker: "w3" };
const EMPTY = view([]);
const noop = () => {};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  fixture.get.mockReset();
});

test("a live row lists its two conversations, then where it may only post; today's row its one", () => {
  render(
    <TestIntlProvider>
      <AgentWorkersGroup agentId="agent-1" parentHandle="tenny" view={view([
        row({ conversations: [{ mode: "full", object: "#eng:#7", objectKind: "task" }, { mode: "full", object: "#eng:5be3e1aa", objectKind: "thread" }, { mode: "post", object: "#announcements" }] }),
        row({ worker: "w2", launchId: "worker-w2-abc" }),
      ])} canStop={false} computerOffline={false} />
    </TestIntlProvider>,
  );
  expect(screen.getAllByTestId("worker-row").map((each) => each.textContent)).toEqual([
    "w1#eng:#7 and #eng:5be3e1aa · can also post in #announcements · 12m 0s",
    "w2#eng:#7 · 12m 0s",
  ]);
});

test("the timeline shows a delegate, a post-only delegate and an undelegate, each with its conversation", async () => {
  fixture.get.mockResolvedValue({ data: { launchId: "worker-w1-abc", events: [
    { seq: 1, kind: "handed_out", data: { object: "#eng:#7", objectKind: "task" }, occurredAt: "2026-11-27T10:00:00.000Z" },
    { seq: 2, kind: "delegated", data: { mode: "full", object: "#eng:5be3e1aa", objectKind: "thread" }, occurredAt: "2026-11-27T10:01:00.000Z" },
    { seq: 3, kind: "delegated", data: { mode: "post", object: "#announcements" }, occurredAt: "2026-11-27T10:02:00.000Z" },
    { seq: 4, kind: "undelegated", data: { mode: "full", object: "#eng:5be3e1aa", objectKind: "thread" }, occurredAt: "2026-11-27T10:03:00.000Z" },
  ] } });
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <WorkerTimelineDetail agentId="agent-1" open={OPEN} parentHandle="tenny" live={null} ended={null} view={EMPTY} canStop={false} computerOffline={false} onBack={noop} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const texts = () => screen.getAllByTestId("worker-timeline-event").map((each) => each.textContent ?? "");
  await waitFor(() => expect(texts().length).toBe(4));
  const lines = texts();
  expect(lines[1]).toContain("Handed over by @tenny");
  expect(lines[1]).toContain("#eng:5be3e1aa");
  expect(lines[2]).toContain("Allowed to post here by @tenny");
  expect(lines[2]).toContain("#announcements");
  expect(lines[3]).toContain("Handed back to @tenny");
  expect(lines[3]).toContain("#eng:5be3e1aa");
});

test("a Worker that holds nothing: its row says so; Stop says nothing goes back, and one of several says they all go back", () => {
  const { object: _object, objectKind: _objectKind, ...rest } = row({ worker: "w3", launchId: "worker-w3-abc", conversations: [{ mode: "post", object: "#announcements" }] });
  const nothing = rest as WorkersReadRow;
  const mount = (workers: WorkersReadRow[]) => render(
    <TestIntlProvider>
      <AgentWorkersGroup agentId="agent-1" parentHandle="tenny" view={view(workers)} canStop computerOffline={false} />
    </TestIntlProvider>,
  );
  mount([nothing]);
  expect(screen.getByTestId("worker-row").textContent).toContain("w3holds no conversation · can also post in #announcements · 12m 0s");
  fireEvent.click(screen.getByTestId("worker-stop"));
  expect(screen.getByText("It holds no conversation, so nothing goes back to @tenny.")).toBeTruthy();
  cleanup();
  mount([row({ conversations: [{ mode: "full", object: "#eng:#7", objectKind: "task" }, { mode: "full", object: "#eng:5be3e1aa", objectKind: "thread" }] })]);
  fireEvent.click(screen.getByTestId("worker-stop"));
  expect(screen.getByText("#eng:#7 and #eng:5be3e1aa go back to @tenny.")).toBeTruthy();
});

test("the timeline of a Worker that holds nothing is titled by its name alone, with no conversation line", async () => {
  fixture.get.mockResolvedValue({ data: { launchId: "worker-w3-abc", events: [
    { seq: 1, kind: "handed_out", data: { conversations: [] }, occurredAt: "2026-11-27T10:00:00.000Z" },
  ] } });
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <WorkerTimelineDetail agentId="agent-1" open={OPEN_NOTHING} parentHandle="tenny" live={null} ended={null} view={EMPTY} canStop={false} computerOffline={false} onBack={noop} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  await waitFor(() => expect(screen.getAllByTestId("worker-timeline-event").length).toBe(1));
  expect(screen.getByRole("heading").textContent).toBe("w3");
  expect(screen.queryByText("Handled conversation")).toBeNull();
});
