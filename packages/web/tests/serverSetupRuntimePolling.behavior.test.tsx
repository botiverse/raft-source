import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, test, vi } from "vitest";
import { getSetupRuntimeOptions } from "@botiverse/raft-shared";
import type { RuntimeSelectionOption } from "@botiverse/raft-shared";
import api from "../src/api/client";
import ServerSetupProjectionGate from "../src/components/onboarding/ServerSetupProjectionGate";
import { useServerSetupRevision } from "../src/components/onboarding/serverSetupProjection";
import {
  buildMachineSetupSignature,
  RUNTIME_DETECT_POLL_INTERVAL_MS,
} from "../src/components/onboarding/useComputerRuntimeSetupSync";
import {
  CONNECT_POLL_INTERVAL_MS,
  useComputerConnectionWatch,
} from "../src/hooks/useComputerConnectionWatch";
import { useMachineStore } from "../src/store/machineStore";
import type { Machine } from "../src/store/machineStore";
import { useOnboardingAnnouncementGateStore } from "../src/store/onboardingAnnouncementGateStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

function readyRuntimeOptions(runtimeIds: readonly string[]): RuntimeSelectionOption[] {
  const installed = new Set(runtimeIds);
  return getSetupRuntimeOptions().map((runtime) => {
    const capabilityStatus = installed.has(runtime.id)
      ? ("available" as const)
      : runtime.binary === ""
        ? ("update_required" as const)
        : ("not_installed" as const);
    return {
      runtimeId: runtime.id,
      capabilityStatus,
      admissionStatus: "available_for_new" as const,
      admissionReason: null,
      current: false,
      availableForNew: true,
      manageableForCurrentAgent: false,
      canSelectInThisContext: capabilityStatus === "available",
    };
  });
}

function makeComputer(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "computer-1",
    name: "linux-testbed-1",
    description: null,
    status: "online",
    statusVersion: 1,
    apiKeyPrefix: null,
    runtimes: [],
    runtimeDetection: { status: "pending", updatedAtMs: 1_000 },
    hostname: "linux-testbed-1",
    os: "linux",
    daemonVersion: "1.26.0",
    isComputer: true,
    computerAttachedByCurrentUser: true,
    controlledByCurrentUser: true,
    lastHeartbeat: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

const CHECKING_PROJECTION = {
  surface: "computer_runtime",
  phase: "in_progress",
  currentStep: "computer_runtime",
  blocksChat: true,
  allowedExits: ["reset", "return_to_server"],
  sideEffectState: { transitions: "enabled", completion: "disabled" },
  gateReason: "runtime_checking",
  computerStatus: "online",
  runtimeStatus: "checking",
  runtimeOptions: [],
  hasConnectedComputer: true,
  offlineComputers: [],
  postSetup: { surveyPending: false, handoffPending: false },
};

const READY_PROJECTION = {
  surface: "create_agent",
  phase: "in_progress",
  currentStep: "create_agent",
  blocksChat: true,
  allowedExits: ["reset", "return_to_server"],
  sideEffectState: { transitions: "enabled", completion: "disabled" },
  gateReason: "official_onboarding_agent_missing",
  computerStatus: "online",
  runtimeStatus: "ready_recommended",
  runtimeOptions: readyRuntimeOptions(["claude", "codex"]),
  hasConnectedComputer: true,
  offlineComputers: [],
  postSetup: { surveyPending: false, handoffPending: false },
};

function renderDedicatedGate() {
  return render(
    <TestIntlProvider>
      <MemoryRouter>
        <ServerSetupProjectionGate
          serverId="server-1"
          serverSlug="qa-prod"
          completionWakeGeneration="webview:1"
          dedicatedSurface
        />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

beforeEach(() => {
  useServerSetupRevision.setState({ revision: 0 });
  useOnboardingAnnouncementGateStore.setState({ byServerId: {} });
  useServerStore.setState({
    ...useServerStore.getInitialState(),
    current: { id: "server-1", slug: "qa-prod", name: "QA Prod", role: "owner", plan: "free" } as never,
    serverEpoch: 1,
  });
});

afterEach(() => {
  vi.useRealTimers();
  delete (document as { visibilityState?: unknown }).visibilityState;
  api.get = originalGet as typeof api.get;
  api.post = originalPost as typeof api.post;
  cleanup();
  useMachineStore.setState(useMachineStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useOnboardingAnnouncementGateStore.setState({ byServerId: {} });
});

test("buildMachineSetupSignature tracks runtimeDetection transitions even when runtimes remain empty", () => {
  const pending = makeComputer({ runtimes: [], runtimeDetection: { status: "pending", updatedAtMs: 100 } });
  const completeEmpty = makeComputer({ runtimes: [], runtimeDetection: { status: "complete", updatedAtMs: 200 } });
  assert.notEqual(
    buildMachineSetupSignature([pending]),
    buildMachineSetupSignature([completeEmpty]),
    "detection finishing with 0 runtimes must change the signature so setup-projection refreshes",
  );
});

test("standalone onboarding keeps polling after computer connects until runtime detection finishes, then stops once ready", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });

  let serverMachines: Machine[] = [makeComputer()];
  let serverProjection: Record<string, unknown> = CHECKING_PROJECTION;
  let machineFetches = 0;
  let projectionFetches = 0;

  api.get = (async (url: string) => {
    if (url.includes("/setup-projection")) {
      projectionFetches += 1;
      return { data: serverProjection };
    }
    if (url.includes("/machines")) {
      machineFetches += 1;
      return { data: { machines: serverMachines } };
    }
    return { data: [] };
  }) as typeof api.get;

  renderDedicatedGate();

  await waitFor(() => {
    assert.ok(screen.queryByRole("heading", { name: "Connect a computer" }) !== null);
    assert.ok(screen.queryByText(/linux-testbed-1 is connected\./i) !== null);
    assert.ok(screen.queryByText(/Detecting runtime/i) !== null);
  });
  assert.equal((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled, true);

  // Computer finishes detecting runtimes on the server, with NO WebSocket push (standalone WebView).
  serverMachines = [
    makeComputer({
      runtimes: ["claude", "codex"],
      runtimeDetection: { status: "complete", updatedAtMs: 5_000 },
    }),
  ];
  serverProjection = READY_PROJECTION;

  await act(async () => {
    await vi.advanceTimersByTimeAsync(RUNTIME_DETECT_POLL_INTERVAL_MS);
  });

  await waitFor(() => {
    assert.equal((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled, false);
  });

  // Once runtime is ready, background polling stops cleanly.
  const machinesAtReady = machineFetches;
  const projectionsAtReady = projectionFetches;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(RUNTIME_DETECT_POLL_INTERVAL_MS * 4);
  });
  assert.equal(machineFetches, machinesAtReady, "no further machine polls after runtime is ready");
  assert.equal(projectionFetches, projectionsAtReady, "no further projection polls after runtime is ready");

  // Clicking Next advances cleanly to Meet Cindy using the held projection.
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  await waitFor(() => {
    assert.ok(screen.queryByText("Meet Cindy") !== null);
  });
});

test("returning to foreground (visibilitychange) immediately refreshes runtime readiness without waiting for the next poll", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });

  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });

  let serverMachines: Machine[] = [makeComputer()];
  let serverProjection: Record<string, unknown> = CHECKING_PROJECTION;
  let machineFetches = 0;

  api.get = (async (url: string) => {
    if (url.includes("/setup-projection")) return { data: serverProjection };
    if (url.includes("/machines")) {
      machineFetches += 1;
      return { data: { machines: serverMachines } };
    }
    return { data: [] };
  }) as typeof api.get;

  renderDedicatedGate();

  await waitFor(() => {
    assert.ok(screen.queryByText(/Detecting runtime/i) !== null);
  });

  // User switches away to Chrome to approve auth: page becomes hidden, polling pauses.
  visibility = "hidden";
  await act(async () => {
    document.dispatchEvent(new window.Event("visibilitychange"));
  });
  const fetchesWhileHiddenStart = machineFetches;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(RUNTIME_DETECT_POLL_INTERVAL_MS * 3);
  });
  assert.equal(machineFetches, fetchesWhileHiddenStart, "hidden page does not poll");

  // Runtimes finish while user is in browser.
  serverMachines = [
    makeComputer({
      runtimes: ["claude"],
      runtimeDetection: { status: "complete", updatedAtMs: 8_000 },
    }),
  ];
  serverProjection = READY_PROJECTION;

  // User returns to the onboarding page: refreshes immediately without advancing the poll timer.
  visibility = "visible";
  await act(async () => {
    document.dispatchEvent(new window.Event("visibilitychange"));
  });

  await waitFor(() => {
    assert.equal((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled, false);
  });
});

test("runtime poll still refreshes setup-projection directly when machine list is unchanged after a transient projection failure", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });

  const onlineWithRuntimes = makeComputer({
    runtimes: ["claude"],
    runtimeDetection: { status: "complete", updatedAtMs: 2_000 },
  });
  let serverProjection: Record<string, unknown> = CHECKING_PROJECTION;

  api.get = (async (url: string) => {
    if (url.includes("/setup-projection")) return { data: serverProjection };
    if (url.includes("/machines")) return { data: { machines: [onlineWithRuntimes] } };
    return { data: [] };
  }) as typeof api.get;

  renderDedicatedGate();

  await waitFor(() => {
    assert.ok(screen.queryByText(/Detecting runtime/i) !== null);
    assert.equal((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled, true);
  });

  // Projection settles on the server without any further change to the machines payload.
  serverProjection = READY_PROJECTION;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(RUNTIME_DETECT_POLL_INTERVAL_MS);
  });

  await waitFor(() => {
    assert.equal((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled, false);
  });
});

test("useComputerConnectionWatch pauses while hidden and immediately loads machines on foreground return", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });

  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });

  let loads = 0;
  useMachineStore.setState({
    machines: [],
    loadMachines: async () => {
      loads += 1;
    },
  } as never);

  const hook = renderHook(() => useComputerConnectionWatch({ active: true }));

  await act(async () => {
    await vi.advanceTimersByTimeAsync(CONNECT_POLL_INTERVAL_MS);
  });
  assert.equal(loads, 1);

  visibility = "hidden";
  await act(async () => {
    document.dispatchEvent(new window.Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(CONNECT_POLL_INTERVAL_MS * 3);
  });
  assert.equal(loads, 1, "does not poll while hidden");

  visibility = "visible";
  await act(async () => {
    document.dispatchEvent(new window.Event("visibilitychange"));
  });
  assert.equal(loads, 2, "returning to foreground triggers an immediate machine refresh");

  hook.unmount();
});

test("clicking Next ignores a stale in-flight computer_runtime projection response", async () => {
  let resolveStaleProjection: ((value: { data: Record<string, unknown> }) => void) | null = null;
  let mode: "checking" | "ready" | "hold_stale" = "checking";

  api.get = (async (url: string) => {
    if (url.includes("/machines")) {
      return {
        data: {
          machines: [
            makeComputer({
              runtimes: ["claude"],
              runtimeDetection: { status: "complete", updatedAtMs: 3_000 },
            }),
          ],
        },
      };
    }
    if (!url.includes("/setup-projection")) return { data: [] };
    if (mode === "checking") return { data: CHECKING_PROJECTION };
    if (mode === "ready") return { data: READY_PROJECTION };
    return new Promise((resolve) => {
      resolveStaleProjection = resolve;
    });
  }) as typeof api.get;

  renderDedicatedGate();

  await waitFor(() => {
    assert.ok(screen.queryByRole("heading", { name: "Connect a computer" }) !== null);
    assert.equal((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled, true);
  });

  // Transition server projection to ready and pick it up via a machine detection update.
  mode = "ready";
  await act(async () => {
    useMachineStore.setState({
      machines: [
        makeComputer({
          runtimes: ["claude", "codex"],
          runtimeDetection: { status: "complete", updatedAtMs: 4_000 },
        }),
      ],
    });
  });

  await waitFor(() => {
    assert.equal((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled, false);
  });

  // Start a slow projection read while still on computer_runtime.
  mode = "hold_stale";
  await act(async () => {
    useServerSetupRevision.getState().bump();
  });
  await waitFor(() => assert.ok(resolveStaleProjection !== null));

  // User clicks Next before the slower read settles.
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  await waitFor(() => {
    assert.ok(screen.queryByText("Meet Cindy") !== null);
  });

  // The stale computer_runtime response arrives late and must not bounce the user backward.
  await act(async () => {
    resolveStaleProjection!({ data: CHECKING_PROJECTION });
  });
  assert.ok(screen.queryByText("Meet Cindy") !== null);
  assert.ok(screen.queryByRole("heading", { name: "Connect a computer" }) === null);
});
