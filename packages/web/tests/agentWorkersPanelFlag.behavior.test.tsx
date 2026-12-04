// Worker v1: with `worker_v1` off (no `workers` prop) the Activity tab's
// sub-agents view is exactly as before: titled Subagents, no Workers read, no
// "runtime sub-agent". On: titled Workers, the Workers read, the agent's
// Workers first and each runtime sub-agent saying what it is.
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import AgentActivityLog from "../src/components/agent/AgentActivityLog";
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
