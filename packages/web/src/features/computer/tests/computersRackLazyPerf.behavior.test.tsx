// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";
import type { RuntimeAccountUsageProvider, RuntimeAccountUsageSnapshot } from "@botiverse/raft-shared";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { AgentRackSlot } from "../../../components/machine/rack/AgentRackSlot";
import { RackUsageCell, useRackRuntimeUsages } from "../../../components/machine/rack/RackRuntimeUsage";
import { RackSlotStrip } from "../../../components/machine/rack/RackSlotStrip";
import { TruncatedTooltip } from "../../../components/message/TruncatedTooltip";
import { useDeferredTooltip } from "../../../components/ui/DeferredTooltip";
import Tooltip from "../../../components/ui/Tooltip";
import { useAgentStore } from "../../../store/agentStore";
import type { Agent } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import { useComputersRackFilters } from "../../../store/computersRackFilterPreference";
import { useMachineStore } from "../../../store/machineStore";
import type { Machine } from "../../../store/machineStore";
import { useServerStore } from "../../../store/serverStore";
import type { Server } from "../../../store/serverStore";
import { runtimeAccountUsageClient } from "../../../utils/runtimeAccountUsageClient";
import { runtimeAuthClient } from "../../../utils/runtimeAuthClient";
import { ComputersRackList } from "../ComputersRackList";
import { RackRowMenu } from "../RackRowMenu";

const initialAgentState = useAgentStore.getState();
const initialAuthState = useAuthStore.getState();
const initialMachineState = useMachineStore.getState();
const initialServerState = useServerStore.getState();
const initialFilterState = useComputersRackFilters.getState();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  runtimeAccountUsageClient.clear();
  runtimeAuthClient.clear();
  useAgentStore.setState(initialAgentState, true);
  useAuthStore.setState(initialAuthState, true);
  useMachineStore.setState(initialMachineState, true);
  useServerStore.setState(initialServerState, true);
  useComputersRackFilters.setState(initialFilterState, true);
});

function makeMachine(id: string, runtimes: string[] = ["claude", "codex"], extra: Partial<Machine> = {}): Machine {
  return {
    id,
    name: `machine-${id}`,
    description: null,
    status: "online",
    statusVersion: 1,
    apiKeyPrefix: null,
    runtimes,
    hostname: `${id}.local`,
    os: "linux",
    daemonVersion: "1.25.19",
    isComputer: true,
    computerVersion: "1.0.69",
    lastHeartbeat: "2026-11-27T12:00:00.000Z",
    createdAt: "2026-11-27T00:00:00.000Z",
    ...extra,
  };
}

function makeAgent(id: string, machineId: string): Agent {
  return {
    id,
    name: `agent-${id}`,
    displayName: `Agent ${id}`,
    avatarUrl: null,
    machineId,
    runtime: "claude",
    status: "online",
    description: null,
    role: null,
    external: false,
    deletedAt: null,
    createdAt: "2026-11-27T00:00:00.000Z",
  } as Agent;
}

function makeSnapshot(provider: RuntimeAccountUsageProvider, usedRatio: number): RuntimeAccountUsageSnapshot {
  return {
    protocolVersion: 2,
    provider,
    collectedAt: "2026-11-27T12:00:00.000Z",
    staleAfter: "2099-11-27T12:30:00.000Z",
    collectorVersion: "1.0.0",
    accounts: [{
      accountKey: "a".repeat(64),
      maskedLabel: "t***@raft.build",
      planLabel: "Pro",
      health: "ok",
      windows: [{ id: "primary", label: "5h", status: "ok", usedRatio, resetsAt: "2099-11-27T17:00:00.000Z" }],
    }],
  };
}

function makeUpgradeStub(): Parameters<typeof RackRowMenu>[0]["upgrade"] {
  return {
    cardState: { kind: "upToDate" },
    recommendRepair: false,
    computerVersionFact: { kind: "current" },
    versionTier: { kind: "none" },
    webUpgradeOn: true,
    upgradeRefusal: null,
    upgradeRequest: null,
    requestOutcomeStillTrue: false,
    upgradeFailureHint: null,
    upgradeDiskFull: null,
    noResponseMessageId: "machine.detail.upgradeStatus.noResponse",
    upgradeInFlight: null,
    upgradeReconnecting: false,
    upgradeReconnectOverdue: false,
    startUpgrade: () => {},
    confirmingUpgradeVersion: null,
    confirmUpgrade: () => {},
    cancelUpgrade: () => {},
  } as Parameters<typeof RackRowMenu>[0]["upgrade"];
}

function makeRestartStub(): Parameters<typeof RackRowMenu>[0]["restartState"] {
  return {
    progress: null,
    restart: () => {},
    confirmingRestart: false,
    confirmRestart: () => {},
    cancelRestart: () => {},
  };
}

test("useRackRuntimeUsages fetches each (machine, provider) once without O(K^2) subscribe storms and applies targeted cache updates", async () => {
  const machines = [makeMachine("m1"), makeMachine("m2"), makeMachine("m3")];
  const resolvers = new Map<string, (val: { state: "fresh"; snapshot: RuntimeAccountUsageSnapshot }) => void>();
  const readSpy = vi.spyOn(runtimeAccountUsageClient, "read").mockImplementation((serverId, machineId, provider) => {
    const key = `${serverId}:${machineId}:${provider}`;
    return new Promise((resolve) => {
      resolvers.set(key, resolve);
    });
  });

  let latest: ReadonlyMap<string, unknown> = new Map();
  function Harness() {
    const map = useRackRuntimeUsages(machines, "s1", () => true);
    latest = map;
    return <div data-testid="count">{map.size}</div>;
  }

  render(<Harness />);
  await waitFor(() => {
    assert.equal(readSpy.mock.calls.length, 6, "3 machines x 2 providers = 6 reads");
  });

  await act(async () => {
    for (const [key, resolve] of resolvers) {
      const provider = key.split(":")[2] as RuntimeAccountUsageProvider;
      resolve({ state: "fresh", snapshot: makeSnapshot(provider, 0.35) });
    }
    await new Promise((r) => setTimeout(r, 30));
  });
  assert.equal(readSpy.mock.calls.length, 6, "no O(K^2) re-reads after responses resolve");

  const refreshed = makeSnapshot("claude", 0.77);
  await act(async () => {
    runtimeAccountUsageClient.storeSnapshot("s1", "m1", "claude", refreshed);
    await new Promise((r) => setTimeout(r, 30));
  });
  assert.equal(readSpy.mock.calls.length, 6);
  const m1Results = latest.get("m1") as { claude?: { snapshot?: RuntimeAccountUsageSnapshot } } | undefined;
  assert.equal(m1Results?.claude?.snapshot?.accounts[0]?.windows[0]?.usedRatio, 0.77);
});

test("useRackRuntimeUsages uses warm peek immediately, chunks >18 uncached reads, and never lets same-frame FAILED_READ clobber a fresh snapshot", async () => {
  vi.useFakeTimers();
  const warmSnap = makeSnapshot("claude", 0.2);
  runtimeAccountUsageClient.storeSnapshot("s1", "m0", "claude", warmSnap);

  // 12 machines x 2 providers = 24 targets: 1 warm hit + 23 uncached (batches of 18 + 5).
  const machines = Array.from({ length: 12 }, (_, idx) => makeMachine(`m${idx}`));
  let rejectM1Claude: ((err: Error) => void) | null = null;
  const readSpy = vi.spyOn(runtimeAccountUsageClient, "read").mockImplementation((_serverId, machineId, provider) => {
    if (machineId === "m1" && provider === "claude") {
      return new Promise((_resolve, reject) => {
        rejectM1Claude = reject;
      });
    }
    return Promise.resolve({ state: "fresh", snapshot: makeSnapshot(provider, 0.5) });
  });

  let latest: ReadonlyMap<string, unknown> = new Map();
  function Harness() {
    const map = useRackRuntimeUsages(machines, "s1", () => true);
    latest = map;
    return <div data-testid="count">{map.size}</div>;
  }

  render(<Harness />);
  // Warm cache hit is applied immediately before any uncached read fires.
  assert.equal(readSpy.mock.calls.length, 0);
  const m0Warm = latest.get("m0") as { claude?: { snapshot?: RuntimeAccountUsageSnapshot } } | undefined;
  assert.equal(m0Warm?.claude?.snapshot?.accounts[0]?.windows[0]?.usedRatio, 0.2);

  // First rAF schedules batch 1 via setTimeout(0); stepping one timer at a time verifies 18 -> 23 chunking.
  await act(async () => {
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextTimer();
  });
  assert.equal(readSpy.mock.calls.length, 18, "first chunk bounded to 18");

  // Second timer(0) dispatches remaining 5 uncached targets (total 23; m0/claude skipped).
  await act(async () => {
    vi.advanceTimersToNextTimer();
  });
  assert.equal(readSpy.mock.calls.length, 23, "remaining 5 uncached targets dispatched in second chunk");

  // Same-frame race: fresh storeSnapshot queued before read() rejects must NOT be overwritten by FAILED_READ.
  const freshSnap = makeSnapshot("claude", 0.88);
  await act(async () => {
    runtimeAccountUsageClient.storeSnapshot("s1", "m1", "claude", freshSnap);
    rejectM1Claude?.(new Error("transient network error"));
    await Promise.resolve();
    vi.advanceTimersByTime(30);
  });
  const m1Fresh = latest.get("m1") as { claude?: { state?: string; snapshot?: RuntimeAccountUsageSnapshot | null } } | undefined;
  assert.equal(m1Fresh?.claude?.state, "fresh");
  assert.equal(m1Fresh?.claude?.snapshot?.accounts[0]?.windows[0]?.usedRatio, 0.88);
});

test("RackUsageCell skips eager runtime-auth, opens on desktop click, and opens on first mobile touch tap without focus hijacking", async () => {
  const machine = makeMachine("m1", ["codex"]);
  const snapshot = makeSnapshot("codex", 0.42);
  const authSpy = vi.spyOn(runtimeAuthClient, "read").mockResolvedValue({
    status: { collectedAt: "2026-11-27T12:00:00.000Z", runtimes: { codex: { kind: "logged_in" } } },
    availability: "ok",
    canAct: true,
  });
  vi.spyOn(runtimeAccountUsageClient, "read").mockResolvedValue({ state: "fresh", snapshot });

  const { unmount } = render(
    <TestIntlProvider>
      <RackUsageCell
        machine={machine}
        column={{ provider: "codex", runtimeId: "codex" }}
        results={{ codex: { state: "fresh", snapshot } }}
        serverId="s1"
        className="w-24"
      />
    </TestIntlProvider>,
  );

  const trigger = screen.getByTestId("rack-usage-m1-codex");
  assert.equal(trigger.getAttribute("data-usage"), "value");
  assert.equal(authSpy.mock.calls.length, 0, "no eager runtime-auth call before interaction");

  fireEvent.click(trigger);
  await waitFor(() => {
    assert.equal(screen.queryByRole("dialog") !== null, true, "click lazily mounts and opens pinned dialog");
  });
  assert.equal(authSpy.mock.calls.length, 1, "runtime-auth fetched only after opening the card");
  unmount();

  // Mobile viewport touch tap: 100ms finger press -> pointerUp -> focus -> click must open sheet on first tap.
  const originalMatchMedia = window.matchMedia;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query.includes("max-width: 767px"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  try {
    render(
      <TestIntlProvider>
        <RackUsageCell
          machine={machine}
          column={{ provider: "codex", runtimeId: "codex" }}
          results={{ codex: { state: "fresh", snapshot } }}
          serverId="s1"
          className="w-24"
        />
      </TestIntlProvider>,
    );
    const mobileTrigger = screen.getByTestId("rack-usage-m1-codex");
    fireEvent.pointerDown(mobileTrigger, { pointerType: "touch", button: 0 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    fireEvent.pointerUp(mobileTrigger, { pointerType: "touch" });
    fireEvent.focus(mobileTrigger);
    // Focus during tap must NOT swap the idle button before click arrives.
    assert.equal(screen.queryByRole("dialog") === null, true);
    fireEvent.click(mobileTrigger);
    await waitFor(() => {
      assert.equal(screen.queryByRole("dialog") !== null, true, "first touch tap opens dialog/drawer");
    });
  } finally {
    Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  }
});

test("RackRowMenu mounts lazily on click, focuses first item on ArrowDown and last item on ArrowUp", async () => {
  const machine = makeMachine("m1");
  const upgrade = makeUpgradeStub();
  const restartState = makeRestartStub();

  const firstRender = render(
    <TestIntlProvider>
      <RackRowMenu machine={machine} agents={[]} canManage canControl upgrade={upgrade} restartState={restartState} />
    </TestIntlProvider>,
  );

  assert.equal(screen.queryByTestId("rack-row-delete-m1") === null, true, "menu items not mounted while idle");
  fireEvent.click(screen.getByTestId("rack-row-menu-m1"));
  await waitFor(() => {
    assert.equal(screen.queryByTestId("rack-row-delete-m1") !== null, true, "click opens menu");
  });
  firstRender.unmount();

  const { unmount } = render(
    <TestIntlProvider>
      <RackRowMenu machine={machine} agents={[]} canManage canControl upgrade={upgrade} restartState={restartState} />
    </TestIntlProvider>,
  );

  assert.equal(screen.queryByTestId("rack-row-delete-m1") === null, true, "menu items not mounted while idle");
  fireEvent.keyDown(screen.getByTestId("rack-row-menu-m1"), { key: "ArrowDown" });
  await waitFor(() => {
    assert.equal(screen.queryByTestId("rack-row-create-agent-m1") !== null, true, "ArrowDown opens menu");
    assert.equal(document.activeElement?.getAttribute("data-testid"), "rack-row-create-agent-m1");
  });
  unmount();

  render(
    <TestIntlProvider>
      <RackRowMenu machine={machine} agents={[]} canManage canControl upgrade={upgrade} restartState={restartState} />
    </TestIntlProvider>,
  );
  fireEvent.keyDown(screen.getByTestId("rack-row-menu-m1"), { key: "ArrowUp" });
  await waitFor(() => {
    assert.equal(screen.queryByTestId("rack-row-delete-m1") !== null, true, "ArrowUp opens menu");
    assert.equal(document.activeElement?.getAttribute("data-testid"), "rack-row-delete-m1");
  });
});

test("RackSlotStrip respects inlineMaxSlots (4 for cards/phone, 1 for desktop list)", () => {
  const { rerender } = render(
    <RackSlotStrip testId="strip">
      <span>1</span>
      <span>2</span>
      <span>3</span>
      <span>4</span>
    </RackSlotStrip>,
  );
  assert.equal(screen.getByTestId("strip").getAttribute("data-slot"), null, "no ScrollArea for <=4 slots by default");

  rerender(
    <RackSlotStrip testId="strip">
      <span>1</span>
      <span>2</span>
      <span>3</span>
      <span>4</span>
      <span>5</span>
    </RackSlotStrip>,
  );
  assert.equal(screen.getByTestId("strip").className.includes("mask-fade-x"), true, "ScrollArea enabled for >4 slots");

  rerender(
    <RackSlotStrip testId="strip" inlineMaxSlots={1}>
      <span>1</span>
      <span>2</span>
    </RackSlotStrip>,
  );
  assert.equal(screen.getByTestId("strip").className.includes("mask-fade-x"), true, "desktop list enables ScrollArea for >=2 slots");
});

test("AgentRackSlot cancels deferred PreviewCard hover on dragStart and opens after 200ms hover", async () => {
  vi.useFakeTimers();
  const agent = makeAgent("a1", "m1");
  render(
    <TestIntlProvider>
      <AgentRackSlot agent={agent} draggable />
    </TestIntlProvider>,
  );

  const slot = screen.getByTestId("rack-slot-a1");
  fireEvent.pointerEnter(slot, { pointerType: "mouse" });
  act(() => {
    vi.advanceTimersByTime(100);
  });
  fireEvent.dragStart(slot, { dataTransfer: { setData: () => {}, effectAllowed: "" } });
  act(() => {
    vi.advanceTimersByTime(200);
  });
  assert.equal(screen.getByTestId("rack-slot-a1").getAttribute("data-popup-open"), null, "dragStart cancels pending preview mount");

  fireEvent.pointerEnter(screen.getByTestId("rack-slot-a1"), { pointerType: "mouse" });
  await act(async () => {
    vi.advanceTimersByTime(220);
  });
  assert.equal(screen.getByTestId("rack-slot-a1").getAttribute("data-popup-open") !== null, true, "hover opens PreviewCard after 200ms");
});

test("TruncatedTooltip with measureOnHover opens on first 600ms hover when truncated and cancels on early mouseLeave", () => {
  vi.useFakeTimers();
  render(
    <TestIntlProvider>
      <TruncatedTooltip content="Full long computer description" preset="plain" measureOnHover className="truncate" testId="desc">
        Full long computer description
      </TruncatedTooltip>
    </TestIntlProvider>,
  );

  const span = screen.getByTestId("desc");
  Object.defineProperty(span, "scrollWidth", { configurable: true, value: 300 });
  Object.defineProperty(span, "clientWidth", { configurable: true, value: 120 });

  // Leaving before 600ms keeps Tooltip unmounted.
  fireEvent.mouseEnter(span);
  act(() => {
    vi.advanceTimersByTime(300);
  });
  fireEvent.mouseLeave(span);
  act(() => {
    vi.advanceTimersByTime(400);
  });
  assert.equal(document.querySelector('[data-slot="tooltip-content"]') === null, true, "early leave cancels lazy tooltip mount");

  // Hovering for 600ms with stationary cursor mounts and opens Tooltip on first hover.
  fireEvent.mouseEnter(span);
  act(() => {
    vi.advanceTimersByTime(620);
  });
  const popup = document.querySelector('[data-slot="tooltip-content"]');
  assert.equal(popup !== null, true, "first hover opens tooltip after 600ms");
  assert.equal(popup?.textContent, "Full long computer description");
});

test("useDeferredTooltip preserves keyboard focus, supports 500ms touch long-press, and clears defaultOpen after close", async () => {
  vi.useFakeTimers();
  let lastDefaultOpen = false;
  let lastOnOpenChange: ((open: boolean) => void) | null = null;
  function Demo() {
    const { engaged, defaultOpen, onOpenChange, triggerRef, idleProps } = useDeferredTooltip();
    lastDefaultOpen = defaultOpen;
    lastOnOpenChange = onOpenChange;
    const button = (
      <button ref={triggerRef} type="button" data-testid="btn" {...(engaged ? undefined : idleProps)}>
        Trigger
      </button>
    );
    return engaged ? <Tooltip defaultOpen={defaultOpen} onOpenChange={onOpenChange} content="Helpful detail">{button}</Tooltip> : button;
  }

  const { unmount } = render(<Demo />);
  const button = screen.getByTestId("btn");
  assert.equal(screen.queryByText("Helpful detail") === null, true);

  act(() => {
    button.focus();
  });
  assert.equal(screen.queryByText("Helpful detail") !== null, true);
  assert.equal(document.activeElement?.getAttribute("data-testid"), "btn");
  assert.equal(lastDefaultOpen, true);

  act(() => {
    lastOnOpenChange?.(false);
  });
  assert.equal(lastDefaultOpen, false, "closing clears defaultOpen so remount never spontaneously reopens");
  unmount();

  // Touch long-press: short tap (<500ms) stays closed; 500ms press opens tooltip.
  render(<Demo />);
  const touchBtn = screen.getByTestId("btn");
  fireEvent.pointerDown(touchBtn, { pointerType: "touch" });
  act(() => {
    vi.advanceTimersByTime(200);
  });
  fireEvent.pointerUp(touchBtn, { pointerType: "touch" });
  act(() => {
    vi.advanceTimersByTime(400);
  });
  assert.equal(screen.queryByText("Helpful detail") === null, true, "short touch tap does not trigger tooltip");

  fireEvent.pointerDown(touchBtn, { pointerType: "touch" });
  act(() => {
    vi.advanceTimersByTime(520);
  });
  assert.equal(screen.queryByText("Helpful detail") !== null, true, "500ms touch long-press opens tooltip");
});

test("ComputersRackList renders first 12 rows on initial frame and commits remaining rows and collapsed groups after transition", async () => {
  vi.useFakeTimers();
  const rafQueue: FrameRequestCallback[] = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

  const server: Server = {
    id: "server-1",
    name: "Acme",
    avatarUrl: null,
    slug: "acme",
    ownerId: "user-1",
    onboardingAgentId: null,
    hideHumansFromMembers: false,
    plan: "pro",
    planDowngradedAt: null,
    role: "owner",
    createdAt: "2026-11-27T00:00:00.000Z",
  };
  // 14 online machines across two owner groups: 12 in owner-a, 2 in owner-b.
  const machines: Machine[] = [
    ...Array.from({ length: 12 }, (_, idx) => makeMachine(`a${idx}`, [], { createdBy: "user-1", createdByName: "Alice" })),
    makeMachine("b0", [], { createdBy: "user-2", createdByName: "Bob" }),
    makeMachine("b1", [], { createdBy: "user-2", createdByName: "Bob" }),
  ];

  useServerStore.setState({ current: server, members: [], loadBilling: async () => {} } as never);
  useAuthStore.setState({ user: { id: "user-1" } as never });
  useAgentStore.setState({ agents: [] });
  useMachineStore.setState({
    machines,
    loading: false,
    loadStatus: "loaded",
    computerOperationProgress: {},
    loadMachines: async () => {},
  } as never);
  useComputersRackFilters.setState({ query: "", status: "all", runtimes: [], groupBy: "owner" });

  render(
    <MemoryRouter>
      <TestIntlProvider>
        <ComputersRackList variant="desktop" view="list" />
      </TestIntlProvider>
    </MemoryRouter>,
  );

  // Frame 1: bounded to first 12 rows (Alice's 12 rows; Bob's group deferred below the fold).
  assert.equal(screen.getAllByTestId(/^rack-row-a/).length, 12);
  assert.equal(screen.queryByTestId("rack-row-b0") === null, true, "below-the-fold group deferred on frame 1");

  // Flush rAF + setTimeout(0) so startTransition commits remaining rows & groups.
  await act(async () => {
    while (rafQueue.length > 0) {
      const cb = rafQueue.shift()!;
      cb(performance.now());
    }
    vi.advanceTimersByTime(50);
  });

  assert.equal(screen.queryByTestId("rack-row-b0") !== null, true, "below-the-fold group mounts after post-paint transition");
  assert.equal(screen.queryByTestId("rack-row-b1") !== null, true);
});
