import "../../../../tests/helpers/domSetup";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { vi } from "vitest";
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { getCreatableRuntimeOptions } from "@botiverse/raft-shared";
import type { RuntimeSelectionOption } from "@botiverse/raft-shared";
import api from "../../../api/client";
import RuntimeConfigFields from "../../../components/agent/RuntimeConfigFields";
import { AgentRuntimeConfigEditor } from "../AgentRuntimeConfigEditor";
import { CreateAgentDialog } from "../CreateAgentDialog";
import { useAgentStore } from "../../../store/agentStore";
import type { Agent } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import { useMachineStore } from "../../../store/machineStore";
import type { Machine } from "../../../store/machineStore";
import { useServerStore } from "../../../store/serverStore";
import type { Server } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { minimalRuntimeFormV2Response, RUNTIME_FORM_V2_MARKER } from "../../../../tests/helpers/runtimeFormV2";

// A CLI upgraded outside Raft: the agent forms' runtime field offers its ↻
// (re-detect this Computer's runtimes) in a normal create and in Edit runtime
// config too, not only in onboarding's Create Cindy, to whoever the rescan
// route lets ask, while the Computer is online. Once the Computer has
// detected again, the model list is asked again with ?refresh=1.
// The field owns the ↻ (RuntimeConfigFields calls useRuntimeFormRescan with
// its machineId): no form wires it, so none can leave it out.

configure({ asyncUtilTimeout: 5_000 });
const SLOW = { timeout: 15_000 };

const originalGet = api.get;
const originalPost = api.post;
const originalServerState = useServerStore.getState();
const originalAgentState = useAgentStore.getState();
const originalMachineState = useMachineStore.getState();
const originalAuthState = useAuthStore.getState();
const originalChannelState = useChannelStore.getState();

const MACHINE_ID = "machine-1";
const AGENT_ID = "agent-1";
const RESCAN_URL = `/servers/server-1/machines/${MACHINE_ID}/runtimes/rescan`;
const RESCAN_NAME = "Check this computer's runtimes again";

type Json = Record<string, unknown>;
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../../../../runtime-form/fixtures/${name}`, import.meta.url), "utf8")) as Json;
const optionSourceFixture: Record<string, string> = {
  provider: "claude.option-source.provider.json",
  authType: "claude.option-source.auth-type.json",
  model: "claude.option-source.live.json",
};

const machine: Machine = {
  id: MACHINE_ID, name: "Mac", description: null, status: "online", statusVersion: 1, apiKeyPrefix: null,
  runtimes: ["claude", "cursor"], hostname: "mac.local", os: "darwin", daemonVersion: "0.72.6",
  lastHeartbeat: "2026-07-14T00:00:00.000Z", createdAt: "2026-07-14T00:00:00.000Z",
  runtimeDetection: { status: "complete", updatedAtMs: 1 },
};

let holdFirstModel = false;
let refuseRescan = false;
let releaseModel: (value: unknown) => void = () => undefined;

function seed(role: Server["role"], machineStatus: Machine["status"] = "online", overrides: Partial<Machine> = {}) {
  const gets: string[] = [];
  const posts: string[] = [];
  useServerStore.setState({
    current: { id: "server-1", name: "Lumen", slug: "lumen", avatarUrl: null, ownerId: "owner-1", onboardingAgentId: null, hideHumansFromMembers: false, plan: "pro", planDowngradedAt: null, role, createdAt: "2026-07-14T00:00:00.000Z" },
    members: [],
    billing: null,
    loadBilling: async () => undefined,
  } as never);
  useAuthStore.setState({ user: { id: "viewer-1", name: "viewer", email: "viewer@example.com" } } as never);
  useMachineStore.setState({ loadStatus: "loaded", machines: [{ ...machine, status: machineStatus, ...overrides }] } as never);
  useChannelStore.setState({ channels: [] } as never);
  useAgentStore.setState({ agents: [], loading: false } as never);
  api.get = (async (url: string) => {
    gets.push(url);
    if (holdFirstModel && /\/option-sources\/model\b/.test(url)) {
      holdFirstModel = false;
      await new Promise((resolve) => { releaseModel = resolve; });
    }
    if (url.endsWith("/runtime-options")) {
      return { data: { context: "new_agent", machineId: MACHINE_ID, options: getCreatableRuntimeOptions().filter((r) => r.id !== "grok").map((r) => ({ runtimeId: r.id, capabilityStatus: r.id === "cursor" ? "available" : "not_installed", admissionStatus: "available_for_new", admissionReason: null, current: false, availableForNew: true, manageableForCurrentAgent: false, canSelectInThisContext: r.id === "cursor", ...RUNTIME_FORM_V2_MARKER })) } };
    }
    if (url === `/agents/${AGENT_ID}/runtime-form`) return { data: fixture("claude.edit.json") };
    const sourceId = /\/option-sources\/([^?]+)/.exec(url)?.[1];
    if (sourceId && optionSourceFixture[sourceId]) return { data: fixture(optionSourceFixture[sourceId]) };
    return minimalRuntimeFormV2Response(url) ?? { data: {} };
  }) as never;
  api.post = (async (url: string) => {
    posts.push(url);
    if (refuseRescan && url === RESCAN_URL) throw Object.assign(new Error("forbidden"), { response: { status: 403 } });
    return { data: { requested: true } };
  }) as never;
  return { gets, posts };
}

/** A detection report as the server fans it out, stamped with its own time. */
function push(status: "pending" | "complete", updatedAtMs: number) {
  act(() => {
    useMachineStore.getState().updateMachineCapabilities(MACHINE_ID, undefined, undefined, undefined, undefined, undefined, undefined, { status, updatedAtMs });
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  holdFirstModel = false;
  refuseRescan = false;
  api.get = originalGet;
  api.post = originalPost;
  useServerStore.setState(originalServerState, true);
  useAgentStore.setState(originalAgentState, true);
  useMachineStore.setState(originalMachineState, true);
  useAuthStore.setState(originalAuthState, true);
  useChannelStore.setState(originalChannelState, true);
});

function renderCreate() {
  render(
    <MemoryRouter initialEntries={["/s/lumen"]}>
      <TestIntlProvider locale="en">
        <CreateAgentDialog prefilledName="scout" onClose={() => undefined} fromActionCard />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

const claudeAgent = {
  id: AGENT_ID, serverId: "server-1", name: "claude-worker", displayName: "Claude Worker", status: "inactive",
  runtime: "claude", model: "sonnet", executionMode: "byoc", machineId: MACHINE_ID,
} as unknown as Agent;

const claudeRuntimeOptions: RuntimeSelectionOption[] = [{
  runtimeId: "claude", capabilityStatus: "available", admissionStatus: "available_for_new", admissionReason: null,
  current: true, availableForNew: true, manageableForCurrentAgent: true, canSelectInThisContext: true, ...RUNTIME_FORM_V2_MARKER,
}];

function renderEdit() {
  render(
    <MemoryRouter initialEntries={["/s/lumen"]}>
      <TestIntlProvider locale="en">
        <AgentRuntimeConfigEditor agent={claudeAgent} runtimeOptions={{ options: claudeRuntimeOptions, loading: false }} onClose={() => undefined} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

test("create: the runtime field's ↻ asks the selected Computer to detect again", async () => {
  const { posts } = seed("owner");
  renderCreate();
  const rescan = await screen.findByRole("button", { name: RESCAN_NAME }, SLOW);
  fireEvent.click(rescan);
  await waitFor(() => assert.deepEqual(posts.filter((url) => url === RESCAN_URL), [RESCAN_URL]));
  await waitFor(() => assert.equal((screen.getByRole("button", { name: RESCAN_NAME }) as HTMLButtonElement).disabled, true));
  push("complete", 2);
  await waitFor(() => assert.equal((screen.getByRole("button", { name: RESCAN_NAME }) as HTMLButtonElement).disabled, false));
});

test("create: no ↻ for a viewer the rescan route refuses", async () => {
  seed("member");
  renderCreate();
  await screen.findByRole("combobox", { name: /Runtime/ }, SLOW);
  assert.ok(screen.queryByRole("button", { name: RESCAN_NAME }) === null, "no ↻");
});

test("edit: the ↻ re-detects, then asks for the model list again with refresh once detection completes", async () => {
  const { gets, posts } = seed("owner");
  renderEdit();
  const modelRequests = () => gets.filter((url) => /\/option-sources\/model\b/.test(url));
  await waitFor(() => assert.equal(modelRequests().length, 1), SLOW);
  assert.ok(!modelRequests()[0]!.includes("refresh=1"), "the first load uses the cached list");
  fireEvent.click(await screen.findByRole("button", { name: RESCAN_NAME }));
  await waitFor(() => assert.deepEqual(posts.filter((url) => url === RESCAN_URL), [RESCAN_URL]));
  push("pending", 2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(modelRequests().length, 1, "not while the Computer is still detecting");
  push("complete", 3);
  await waitFor(() => assert.equal(modelRequests().length, 2));
  assert.ok(modelRequests()[1]!.includes("refresh=1"), "the model list is asked again, bypassing the cache");
});

test("edit: no ↻ on an offline Computer, nor for a viewer the rescan route refuses", async () => {
  seed("owner", "offline");
  renderEdit();
  await screen.findByRole("combobox", { name: /Runtime/ }, SLOW);
  assert.ok(screen.queryByRole("button", { name: RESCAN_NAME }) === null, "no ↻");
  cleanup();
  seed("member");
  renderEdit();
  await screen.findByRole("combobox", { name: /Runtime/ }, SLOW);
  assert.ok(screen.queryByRole("button", { name: RESCAN_NAME }) === null, "no ↻");
});

test("edit, a Computer that reports no detection state: the wait running out is done, and the model list is asked again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { gets, posts } = seed("owner", "online", { runtimeDetection: undefined });
  renderEdit();
  const modelRequests = () => gets.filter((url) => /\/option-sources\/model\b/.test(url));
  await waitFor(() => assert.equal(modelRequests().length, 1), SLOW);
  fireEvent.click(await screen.findByRole("button", { name: RESCAN_NAME }));
  await waitFor(() => assert.deepEqual(posts.filter((url) => url === RESCAN_URL), [RESCAN_URL]));
  assert.equal((screen.getByRole("button", { name: RESCAN_NAME }) as HTMLButtonElement).disabled, true, "busy during the wait");
  await act(async () => { await vi.advanceTimersByTimeAsync(10_100); });
  await waitFor(() => assert.equal((screen.getByRole("button", { name: RESCAN_NAME }) as HTMLButtonElement).disabled, false));
  await waitFor(() => assert.equal(modelRequests().length, 2));
  assert.ok(modelRequests()[1]!.includes("refresh=1"));
});

test("onboarding (Create Cindy): the ↻ is there for the Computer's creator, who holds no editMachines", async () => {
  const { posts } = seed("member", "online", { creator: { id: "viewer-1", name: "viewer", displayName: "Viewer", avatarUrl: null } as Machine["creator"] });
  render(
    <MemoryRouter initialEntries={["/s/lumen"]}>
      <TestIntlProvider locale="en">
        <CreateAgentDialog onboarding onboardingShell="step" onClose={() => undefined} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole("button", { name: RESCAN_NAME }, SLOW));
  await waitFor(() => assert.deepEqual(posts.filter((url) => url === RESCAN_URL), [RESCAN_URL]));
});

test("edit: ↻ pressed while the first model list is still loading sends its refresh once the form is ready", async () => {
  holdFirstModel = true;
  const { gets, posts } = seed("owner");
  renderEdit();
  const modelRequests = () => gets.filter((url) => /\/option-sources\/model\b/.test(url));
  await waitFor(() => assert.equal(modelRequests().length, 1), SLOW);
  fireEvent.click(await screen.findByRole("button", { name: RESCAN_NAME }));
  await waitFor(() => assert.deepEqual(posts.filter((url) => url === RESCAN_URL), [RESCAN_URL]));
  push("complete", 2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(modelRequests().length, 1, "nothing to refresh before the form is in");
  await act(async () => { releaseModel(undefined); });
  await waitFor(() => assert.equal(modelRequests().length, 2));
  assert.ok(modelRequests()[1]!.includes("refresh=1"), "the refresh is sent once the first load is done");
});

test("edit: a Computer that reports detection but does not answer within the wait still gets its model refresh", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { gets, posts } = seed("owner");
  renderEdit();
  const modelRequests = () => gets.filter((url) => /\/option-sources\/model\b/.test(url));
  await waitFor(() => assert.equal(modelRequests().length, 1), SLOW);
  fireEvent.click(await screen.findByRole("button", { name: RESCAN_NAME }));
  await waitFor(() => assert.deepEqual(posts.filter((url) => url === RESCAN_URL), [RESCAN_URL]));
  await act(async () => { await vi.advanceTimersByTimeAsync(10_100); });
  await waitFor(() => assert.equal(modelRequests().length, 2));
  assert.ok(modelRequests()[1]!.includes("refresh=1"));
});

test("the field owns its ↻: given only the Computer's id, with nothing else wired, and none for a null one", async () => {
  seed("owner");
  const options = [{ value: "claude", label: "Claude Code" }];
  const { rerender } = render(
    <TestIntlProvider locale="en">
      <RuntimeConfigFields runtime="claude" onRuntimeChange={() => undefined} runtimeOptions={options} machineId={MACHINE_ID} />
    </TestIntlProvider>,
  );
  assert.ok(screen.queryByRole("button", { name: RESCAN_NAME }) !== null, "↻ from the machine id alone");
  rerender(
    <TestIntlProvider locale="en">
      <RuntimeConfigFields runtime="claude" onRuntimeChange={() => undefined} runtimeOptions={options} machineId={null} />
    </TestIntlProvider>,
  );
  assert.ok(screen.queryByRole("button", { name: RESCAN_NAME }) === null, "no Computer, no ↻");
});

test("edit: a refused ↻ sends no model refresh", async () => {
  refuseRescan = true;
  const { gets, posts } = seed("owner");
  renderEdit();
  const modelRequests = () => gets.filter((url) => /\/option-sources\/model\b/.test(url));
  await waitFor(() => assert.equal(modelRequests().length, 1), SLOW);
  fireEvent.click(await screen.findByRole("button", { name: RESCAN_NAME }));
  await waitFor(() => assert.deepEqual(posts.filter((url) => url === RESCAN_URL), [RESCAN_URL]));
  await waitFor(() => assert.equal((screen.getByRole("button", { name: RESCAN_NAME }) as HTMLButtonElement).disabled, false));
  push("complete", 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(modelRequests().length, 1, "no refresh after a refused press");
});
