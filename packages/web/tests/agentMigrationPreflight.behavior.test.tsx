// #proj-raft-computer:#135 item 4: the move dialog declares it reads the target
// preflight (`preflight: "v1"`), shows TARGET_RUNTIME_NOT_READY's reason, and
// only the person's "Move anyway" click sends the override, for that target only.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { AgentMigrationDialog } from "../src/components/agentMigration/AgentMigrationDialog";
import { migrationNoticePresentation } from "../src/components/agentMigration/presentation";
import type { Agent } from "../src/store/agentStore";
import type { Machine } from "../src/store/machineStore";

const fixture = vi.hoisted(() => ({
  api: { get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  showToast: vi.fn(),
}));
vi.mock("../src/api/client", () => ({ default: fixture.api }));
vi.mock("../src/components/toastBridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/components/toastBridge")>()),
  showToast: fixture.showToast,
}));

const AGENT_ID = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6071";
const SOURCE_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const TARGET_ID = "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293";
const OTHER_ID = "6b7c8d9e-0f1a-4b2c-9d4e-5f6071829304";

const agent = { id: AGENT_ID, name: "atlas", displayName: "Atlas", runtime: "claude", machineId: SOURCE_ID, executionMode: "byoc" } as unknown as Agent;
const machine = (id: string, name: string) => ({ id, name, status: "online", runtimes: ["claude"], isComputer: true }) as unknown as Machine;
const machines = [machine(SOURCE_ID, "Source"), machine(TARGET_ID, "Target"), machine(OTHER_ID, "Workstation")];
const onStarted = vi.fn(async () => {});
const VIEWER = { agentName: "Atlas", formatClock: (value: string) => value };

function renderDialog() {
  return render(
    <MemoryRouter>
      <TestIntlProvider>
        <AgentMigrationDialog entry="agent_panel" agent={agent} machines={machines} sourceMachineId={SOURCE_ID} onClose={vi.fn()} onProRequired={vi.fn()} onStarted={onStarted} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

const NOT_READY = {
  response: {
    status: 409,
    data: {
      code: "TARGET_RUNTIME_NOT_READY",
      error: "not signed in",
      details: { failureReason: "TARGET_RUNTIME_NOT_READY", side: "target", runtime: "claude", computerName: "Target", preflight: { kind: "needs_login" } },
    },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  fixture.api.get.mockResolvedValue({ data: {} });
});
afterEach(() => cleanup());

test("a refused move shows why, and Move anyway sends the override for that target only", async () => {
  fixture.api.post.mockRejectedValueOnce(NOT_READY);
  renderDialog();
  fireEvent.submit(document.querySelector("form")!);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Claude Code isn't signed in on Target");
  expect(fixture.api.post).toHaveBeenLastCalledWith(`/agents/${AGENT_ID}/migrate`, { targetComputer: TARGET_ID, preflight: "v1" });

  fixture.api.post.mockResolvedValueOnce({ data: { migrationRef: "mig_x", state: "provisioning", sourceMachineId: SOURCE_ID, targetMachineId: TARGET_ID, preflight: { kind: "needs_login" } } });
  fireEvent.click(screen.getByRole("button", { name: "Move anyway" }));
  await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
  expect(fixture.api.post).toHaveBeenLastCalledWith(`/agents/${AGENT_ID}/migrate`, { targetComputer: TARGET_ID, preflight: "v1", preflightOverride: true });
});

test("a person who may not see the target's runtime accounts is told it can't run there, and may still move anyway (Warden ec05ad82)", async () => {
  fixture.api.post.mockRejectedValueOnce({
    response: { status: 409, data: { ...NOT_READY.response.data, details: { ...NOT_READY.response.data.details, preflight: { kind: "not_ready" } } } },
  });
  renderDialog();
  fireEvent.submit(document.querySelector("form")!);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Claude Code can't run on Target right now");
  expect(alert.textContent).toContain("Ask the computer's owner");
  expect(alert.textContent).not.toMatch(/signed in|usage limit|rejected/);
  fixture.api.post.mockResolvedValueOnce({ data: { migrationRef: "mig_n", state: "provisioning", sourceMachineId: SOURCE_ID, targetMachineId: TARGET_ID, preflight: { kind: "not_ready" } } });
  fireEvent.click(screen.getByRole("button", { name: "Move anyway" }));
  await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
  expect(fixture.api.post).toHaveBeenLastCalledWith(`/agents/${AGENT_ID}/migrate`, { targetComputer: TARGET_ID, preflight: "v1", preflightOverride: true });
});

test("choosing another target after a refusal asks again without the override", async () => {
  fixture.api.post.mockRejectedValueOnce(NOT_READY);
  renderDialog();
  fireEvent.submit(document.querySelector("form")!);
  await screen.findByRole("alert");
  fireEvent.click(screen.getByText("Workstation"));
  expect(screen.queryByRole("button", { name: "Move anyway" })).toBeNull();
  fixture.api.post.mockResolvedValueOnce({ data: { migrationRef: "mig_y", state: "provisioning", sourceMachineId: SOURCE_ID, targetMachineId: OTHER_ID, preflight: { kind: "usable" } } });
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
  expect(fixture.api.post).toHaveBeenLastCalledWith(`/agents/${AGENT_ID}/migrate`, { targetComputer: OTHER_ID, preflight: "v1" });
  expect(fixture.showToast).not.toHaveBeenCalled();
});

test("an unverified preflight does not stop the move and is said", async () => {
  fixture.api.post.mockResolvedValueOnce({ data: { migrationRef: "mig_z", state: "provisioning", sourceMachineId: SOURCE_ID, targetMachineId: TARGET_ID, preflight: { kind: "unverified" } } });
  renderDialog();
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
  expect(fixture.showToast).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining("Started moving to Target without confirming Claude Code sign-in") }));
});

test("a completed move whose agent can't answer on the target reads Moved, can't respond", () => {
  const formatMessage = ((descriptor: { id: string }, values?: Record<string, unknown>) => `${descriptor.id}${values ? JSON.stringify(values) : ""}`) as never;
  const present = (cannotRespond: "needs_login" | "not_ready" | null) => migrationNoticePresentation(formatMessage, {
    agentId: AGENT_ID, migrationRef: "mig_x", state: "completed", revision: 3, targetKind: "computer", targetMachineId: TARGET_ID, cannotRespond,
  }, machines, (value) => value, VIEWER);
  const presentation = present("needs_login");
  expect(presentation).toMatchObject({
    intent: "warning",
    title: "agent.detail.migrationCannotRespondTitle",
    message: expect.stringContaining("agent.detail.migrationCannotRespond.needsLogin"),
  });
  expect(present("not_ready")).toMatchObject({ intent: "warning", message: expect.stringContaining("agent.detail.migrationCannotRespond.notReady") });
  const done = present(null);
  expect(done).toMatchObject({ intent: "success" });
});

test("running Workers: the dialog reads the agent's Workers once and shows the shared warning line; none, stale or a failed read shows nothing, and the move is not blocked", async () => {
  const workersRead = (stale: boolean) => ({
    data: { status: "known", receivedAt: new Date().toISOString(), ageMs: 1_000, stale, digest: "d", workers: [
      { agentId: AGENT_ID, worker: "w1", object: "#eng:#7", objectKind: "task", since: "2026-11-30T09:00:00.000Z", state: "running" },
    ] },
  });
  fixture.api.get.mockImplementation(async (url: string) => (url === `/agents/${AGENT_ID}/workers` ? workersRead(false) : { data: {} }));
  renderDialog();
  const line = await screen.findByTestId("agent-migration-running-workers");
  expect(line.textContent).toBe("1 Worker is running: w1 (#eng:#7). Moving ends it and cuts off its unfinished turn; work left in its directory and messages it had not finished go with the agent to the new Computer.");
  fixture.api.post.mockResolvedValueOnce({ data: { migrationRef: "mig_w", state: "provisioning", sourceMachineId: SOURCE_ID, targetMachineId: TARGET_ID, preflight: { kind: "usable" } } });
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1));
  cleanup();

  fixture.api.get.mockImplementation(async (url: string) => (url === `/agents/${AGENT_ID}/workers` ? workersRead(true) : { data: {} }));
  renderDialog();
  await waitFor(() => expect(fixture.api.get).toHaveBeenCalledWith(`/agents/${AGENT_ID}/workers`));
  expect(screen.queryByTestId("agent-migration-running-workers")).toBeNull();
  cleanup();

  fixture.api.get.mockImplementation(async (url: string) => { if (url === `/agents/${AGENT_ID}/workers`) throw new Error("404"); return { data: {} }; });
  renderDialog();
  await waitFor(() => expect(fixture.api.get).toHaveBeenCalledWith(`/agents/${AGENT_ID}/workers`));
  expect(screen.queryByTestId("agent-migration-running-workers")).toBeNull();
});
