import "./helpers/domSetup";

// #triage:#587 site 4: Computer details › Info, runtime detection did not
// finish. Retry is one "detecting" state until the Computer pushes its answer;
// a refused, offline or failed request, or no answer within 10 s, ends it with
// a line saying why, and Retry only where pressing again can help.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, test, vi } from "vitest";
import api from "../src/api/client";
import { MachineDetailPanel } from "../src/features/computer/MachineDetailPanel";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useMachineStore } from "../src/store/machineStore";
import type { Machine } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { renderWithIntl } from "./helpers/intl";

const initialAgentState = useAgentStore.getState();
const initialAuthState = useAuthStore.getState();
const initialMachineState = useMachineStore.getState();
const initialServerState = useServerStore.getState();

const server: Server = {
  id: "server-1", name: "Acme", avatarUrl: null, slug: "acme", ownerId: "user-owner",
  onboardingAgentId: null, hideHumansFromMembers: false, plan: "free", planDowngradedAt: null,
  role: "admin", createdAt: "2026-10-19T00:00:00.000Z",
};

const computer: Machine = {
  id: "m1", name: "Build Box", description: null, status: "online", statusVersion: 1, apiKeyPrefix: null,
  runtimes: ["claude"], hostname: "build-box", os: "linux x64", daemonVersion: "1.0.0", lastHeartbeat: null,
  createdAt: "2026-10-19T00:00:00.000Z", isComputer: false, computerAttachedByCurrentUser: false,
  creator: null, userId: "user-owner", controlledByCurrentUser: false,
  runtimeDetection: { status: "incomplete", reason: "deadline", unfinishedRuntimes: [], updatedAtMs: 1 },
};
let reportAt = 1;

function Panel() {
  const machine = useMachineStore((s) => s.machines[0]!);
  return <MachineDetailPanel machine={machine} hideHeader deploymentEnv="production" />;
}

function renderAs(role: Server["role"]) {
  useAuthStore.setState({ user: { id: "user-viewer" } } as never);
  useServerStore.setState({ current: { ...server, role }, members: [] });
  useAgentStore.setState({ agents: [] });
  useMachineStore.setState({
    machines: [computer], loading: false, loadStatus: "loaded", loadError: false,
    computerOperationProgress: {}, loadMachines: async () => {},
  });
  return renderWithIntl(
    <MemoryRouter initialEntries={["/s/acme/computers/m1"]}><Panel /></MemoryRouter>,
  );
}

// A detection report as the server fans it out: stamped with its own time.
function push(detection: Omit<NonNullable<Machine["runtimeDetection"]>, "updatedAtMs"> | null) {
  const runtimeDetection = detection && { ...detection, updatedAtMs: ++reportAt };
  act(() => {
    useMachineStore.getState().updateMachineCapabilities("m1", undefined, undefined, undefined, undefined, undefined, undefined, runtimeDetection);
  });
}

const httpError = (status: number) => Object.assign(new Error(String(status)), { response: { status, data: {} } });
const rescans = (post: { mock: { calls: unknown[][] } }) => post.mock.calls.filter(([url]) => String(url).endsWith("/machines/m1/runtimes/rescan")).length;
const row = () => screen.getByTestId("machine-runtime-detection");
const retry = () => screen.queryByRole("button", { name: "Retry" });
const DETECTING = "Detecting runtimes… the list below is the last confirmed one.";

beforeEach(() => {
  reportAt = 1;
  vi.useFakeTimers({ now: new Date("2026-11-23T10:00:00Z") });
  // The machine list answers with the same Computer, as a refetch after an unrelated machine:updated does.
  vi.spyOn(api, "get").mockImplementation(async (url: string) => (String(url).endsWith("/servers/server-1/machines")
    ? { data: { machines: [structuredClone(useMachineStore.getState().machines[0]!)] } }
    : { data: {} }) as never);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  useAgentStore.setState(initialAgentState, true);
  useAuthStore.setState(initialAuthState, true);
  useMachineStore.setState(initialMachineState, true);
  useServerStore.setState(initialServerState, true);
});

async function tick(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

test("Retry stays detecting after the 200 until the Computer pushes its answer", async () => {
  const post = vi.spyOn(api, "post").mockResolvedValue({ data: { requested: true } } as never);
  renderAs("admin");
  fireEvent.click(retry()!);
  await tick();
  assert.equal(rescans(post), 1);
  await tick(5_000);
  assert.equal(row().textContent, DETECTING);
  assert.ok(retry() === null);
  push({ status: "pending" });
  await tick(20_000);
  assert.equal(row().textContent, DETECTING, "a pending push keeps detecting, past the 10 s wait");
  push({ status: "complete" });
  assert.ok(screen.queryByTestId("machine-runtime-detection") === null, "complete: the row goes");
});

test("an incomplete push ends the wait with the new result and Retry", async () => {
  vi.spyOn(api, "post").mockResolvedValue({ data: { requested: true } } as never);
  renderAs("admin");
  fireEvent.click(retry()!);
  await tick();
  push({ status: "incomplete", reason: "child_failed", unfinishedRuntimes: [] });
  assert.match(row().textContent!, /the detection process failed/);
  assert.ok(retry());
  assert.ok(screen.queryByTestId("machine-runtime-detection-rescan-error") === null);
});

test("no push within 10 s: no result, and Retry", async () => {
  vi.spyOn(api, "post").mockResolvedValue({ data: { requested: true } } as never);
  renderAs("admin");
  fireEvent.click(retry()!);
  await tick(9_900);
  assert.equal(row().textContent, DETECTING);
  await tick(200);
  assert.equal(screen.getByTestId("machine-runtime-detection-rescan-error").textContent, "No detection result came back.");
  assert.ok(retry());
});

test("409: the Computer is offline, no Retry", async () => {
  vi.spyOn(api, "post").mockRejectedValue(httpError(409));
  renderAs("admin");
  fireEvent.click(retry()!);
  await tick();
  assert.equal(screen.getByTestId("machine-runtime-detection-rescan-error").textContent, "The Computer is offline, so it can't detect runtimes.");
  assert.ok(retry() === null);
  push({ status: "pending" });
  assert.equal(row().textContent, DETECTING, "back online: its new state replaces the failure");
});

test("403: whom to ask, no button", async () => {
  vi.spyOn(api, "post").mockRejectedValue(httpError(403));
  renderAs("admin");
  fireEvent.click(retry()!);
  await tick();
  assert.equal(screen.getByTestId("machine-runtime-detection-rescan-error").textContent, "Ask the Computer's creator or someone with the Edit Machines capability to retry.");
  assert.ok(retry() === null);
});

test("a network error: the request was not sent, and Retry", async () => {
  const post = vi.spyOn(api, "post").mockRejectedValue(new Error("Network Error"));
  renderAs("admin");
  fireEvent.click(retry()!);
  await tick();
  assert.equal(screen.getByTestId("machine-runtime-detection-rescan-error").textContent, "Couldn't send the detection request.");
  fireEvent.click(retry()!);
  await tick();
  assert.equal(rescans(post), 2);
});

test("without permission: no button, only whom to ask", async () => {
  renderAs("member");
  assert.ok(retry() === null);
  assert.equal(screen.getByTestId("machine-runtime-detection-rescan-hint").textContent, "Ask the Computer's creator or someone with the Edit Machines capability to retry.");
});

test("an unrelated machine-list refetch during the wait is not an answer: still detecting", async () => {
  vi.spyOn(api, "post").mockResolvedValue({ data: { requested: true } } as never);
  renderAs("admin");
  const before = useMachineStore.getState().machines[0];
  fireEvent.click(retry()!);
  await tick();
  await act(async () => { await initialMachineState.loadMachines(); });
  assert.ok(useMachineStore.getState().machines[0] !== before, "the refetch replaced the machine object");
  await tick(1_000);
  assert.equal(row().textContent, DETECTING);
  assert.ok(retry() === null);
});

test("a report that landed before the press is not this press's answer", async () => {
  vi.spyOn(api, "post").mockResolvedValue({ data: { requested: true } } as never);
  renderAs("admin");
  push({ status: "incomplete", reason: "deadline", unfinishedRuntimes: [] });
  fireEvent.click(retry()!);
  await tick(5_000);
  assert.equal(row().textContent, DETECTING);
  await tick(5_100);
  assert.equal(screen.getByTestId("machine-runtime-detection-rescan-error").textContent, "No detection result came back.");
});

test("other HTTP failures: the request failed, and Retry", async () => {
  vi.spyOn(api, "post").mockRejectedValue(httpError(500));
  renderAs("admin");
  fireEvent.click(retry()!);
  await tick();
  assert.equal(screen.getByTestId("machine-runtime-detection-rescan-error").textContent, "The detection request failed.");
  assert.ok(retry() !== null);
});

test("focus: on the line while detecting, back on Retry when it returns", async () => {
  vi.spyOn(api, "post").mockResolvedValue({ data: { requested: true } } as never);
  renderAs("admin");
  retry()!.focus();
  fireEvent.click(retry()!);
  await tick();
  assert.ok(document.activeElement === row(), "the detecting line has focus, not the page");
  await tick(10_100);
  assert.ok(document.activeElement === retry(), "Retry has focus again");
});

test("leaving the page during the wait: the 10 s timer writes nothing", async () => {
  vi.spyOn(api, "post").mockResolvedValue({ data: { requested: true } } as never);
  const error = vi.spyOn(console, "error");
  const view = renderAs("admin");
  fireEvent.click(retry()!);
  await tick();
  view.unmount();
  await tick(20_000);
  assert.equal(vi.getTimerCount(), 0);
  assert.equal(error.mock.calls.filter((call) => /unmounted|act\(/.test(String(call[0]))).length, 0);
});
