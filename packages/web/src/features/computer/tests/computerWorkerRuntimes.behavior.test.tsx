import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { cleanup, fireEvent, render as rtlRender, screen, waitFor } from "@testing-library/react";
import api from "../../../api/client";
import { MachineWorkerRuntimesSection } from "../MachineWorkerRuntimesSection";
import { workerRuntimeRows } from "../workerRuntimeRows";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../../../store/serverFeatureFlags";
import { WORKER_V1_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { useAuthStore } from "../../../store/authStore";
import { useMachineStore } from "../../../store/machineStore";
import type { Machine } from "../../../store/machineStore";
import { useServerStore } from "../../../store/serverStore";
import type { Server } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

// Worker v1 step 2: the Computer page's Runtimes for Workers. One switch per runtime the Computer
// reports; disabled when the server says this viewer may not change them; the line names who can;
// a switch applies at once, goes back when the server refuses and says why under its row.

const render: typeof rtlRender = (ui, options) => rtlRender(ui, { wrapper: TestIntlProvider, ...options });

const initialMachineState = useMachineStore.getState();
const initialServerState = useServerStore.getState();
const initialAuthState = useAuthStore.getState();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useMachineStore.setState(initialMachineState, true);
  useServerStore.setState(initialServerState, true);
  useAuthStore.setState(initialAuthState, true);
  resetServerFeatureFlagsForTests();
});

const server = { id: "server-1", name: "Acme", slug: "acme", role: "member" } as unknown as Server;

function machine(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "m1",
    name: "Build Box",
    description: null,
    status: "online",
    statusVersion: 1,
    apiKeyPrefix: null,
    runtimes: ["claude", "codex"],
    hostname: "build-box",
    os: "linux x64",
    daemonVersion: "1.0.0",
    lastHeartbeat: null,
    createdAt: "2026-10-19T00:00:00.000Z",
    workerRuntimesTurnedOn: [],
    canChangeWorkerRuntimes: true,
    workerRuntimesChangeBy: "any_member",
    ownerUserId: null,
    owner: null,
    ...overrides,
  };
}

function show(target: Machine, workersOn = true) {
  setServerFeatureFlagForTests(server.id, WORKER_V1_FEATURE_FLAG_KEY, workersOn);
  useServerStore.setState({ current: server, members: [] });
  useAuthStore.setState({ user: { id: "me" } } as never);
  useMachineStore.setState({ machines: [target] });
  const Live = () => <MachineWorkerRuntimesSection machine={useMachineStore((s) => s.machines[0]!)} />;
  return render(<Live />);
}

test("rows: the runtimes the Computer reports, then one still turned on it no longer reports", () => {
  assert.deepEqual(workerRuntimeRows({ runtimes: ["claude", "codex"], workerRuntimesTurnedOn: ["pi", "codex"] }), ["claude", "codex", "pi"]);
  assert.deepEqual(workerRuntimeRows({ runtimes: undefined as never, workerRuntimesTurnedOn: undefined }), []);
});

test("a Public Computer: a switch per runtime, the own-runtime line, any member may change it; turning one on sends the whole list and keeps it on", async () => {
  const put = vi.spyOn(api, "put").mockImplementation(async (_path, body) => ({
    data: { machine: machine({ workerRuntimesTurnedOn: (body as { runtimes: string[] }).runtimes }) },
  }) as never);
  show(machine());
  screen.getByText("Workers can always use their agent’s own runtime. Turn on another runtime to let Workers of agents on this Computer use it too: they run on this Computer’s sign-in and quota for it.");
  assert.equal(screen.getByTestId("computer-worker-runtimes-change-by").textContent, "This Computer is Public: any member of this server can change this.");
  const codex = screen.getByTestId("worker-runtime-switch-codex");
  assert.equal(codex.getAttribute("aria-checked"), "false");
  fireEvent.click(codex);
  await waitFor(() => assert.equal(put.mock.calls.length, 1));
  assert.deepEqual(put.mock.calls[0], ["/servers/server-1/machines/m1/worker-runtimes", { runtimes: ["codex"] }]);
  await waitFor(() => assert.equal(screen.getByTestId("worker-runtime-switch-codex").getAttribute("aria-checked"), "true"));
});

test("a refusal: the switch goes back and the server's sentence shows under its row", async () => {
  let reject!: (error: unknown) => void;
  vi.spyOn(api, "put").mockImplementation(() => new Promise((_resolve, rejectPut) => { reject = rejectPut; }) as never);
  show(machine());
  fireEvent.click(screen.getByTestId("worker-runtime-switch-codex"));
  // Shown at once (optimistic).
  await waitFor(() => assert.equal(screen.getByTestId("worker-runtime-switch-codex").getAttribute("aria-checked"), "true"));
  reject({ response: { status: 403, data: { error: "Only an owner or admin of this server can change which runtimes Workers may use on this Computer." } } });
  await waitFor(() => assert.equal(screen.getByTestId("worker-runtime-switch-codex").getAttribute("aria-checked"), "false"));
  assert.equal(screen.getByTestId("worker-runtime-status-codex").textContent, "Only an owner or admin of this server can change which runtimes Workers may use on this Computer.");
});

test("an owned Computer this viewer may not change: the switches are disabled and the line names the Owner; no Make it mine", () => {
  show(machine({
    canChangeWorkerRuntimes: false,
    workerRuntimesChangeBy: "owner_or_admin",
    workerRuntimesTurnedOn: ["codex"],
    ownerUserId: "alice-id",
    owner: { type: "human", id: "alice-id", name: "alice", displayName: "Alice", avatarUrl: null, gravatarHash: "" } as never,
  }));
  assert.ok(screen.getByTestId("worker-runtime-switch-codex").hasAttribute("data-disabled") || (screen.getByTestId("worker-runtime-switch-codex") as HTMLButtonElement).disabled);
  assert.equal(screen.getByTestId("worker-runtime-switch-codex").getAttribute("aria-checked"), "true");
  assert.equal(screen.getByTestId("computer-worker-runtimes-change-by").textContent, "@alice, this Computer’s owner, or a server owner or admin can change this.");
  assert.ok(screen.queryByTestId("computer-worker-runtimes-make-mine") === null, "no Make it mine");
});

test("a Public Computer its viewer connected: Make it mine claims it (the Owner row's action)", async () => {
  const put = vi.spyOn(api, "put").mockImplementation(async () => ({ data: { machine: null } }) as never);
  show(machine({ isComputer: true, computerAttachedByCurrentUser: true }));
  fireEvent.click(screen.getByTestId("computer-worker-runtimes-make-mine"));
  await waitFor(() => assert.equal(put.mock.calls.length, 1));
  assert.deepEqual(put.mock.calls[0], ["/servers/server-1/machines/m1/owner", { ownerUserId: "me" }]);
});

test("a Computer that reports no runtimes says so", () => {
  show(machine({ runtimes: [] }));
  screen.getByTestId("computer-worker-runtimes-none");
});

test("nothing while Workers are off for the server, or from a server that sends no list", () => {
  show(machine(), false);
  assert.ok(screen.queryByTestId("computer-worker-runtimes") === null, "worker_v1 off");
  cleanup();
  show(machine({ workerRuntimesTurnedOn: undefined }));
  assert.ok(screen.queryByTestId("computer-worker-runtimes") === null, "an older server");
});
