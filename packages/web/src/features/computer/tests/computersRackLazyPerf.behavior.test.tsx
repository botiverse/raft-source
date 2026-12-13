// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";
import type { RuntimeAccountUsageProvider, RuntimeAccountUsageSnapshot } from "@botiverse/raft-shared";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { loadLocaleMessages } from "../../../i18n/messages";
import { AgentRackSlot } from "../../../components/machine/rack/AgentRackSlot";
import { RackUsageCell, useRackRuntimeUsages } from "../../../components/machine/rack/RackRuntimeUsage";
import { rackRuntimeCell } from "../../../components/machine/rack/rackRuntimeColumns";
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
import { ComputersAttentionSummary } from "../ComputersAttentionSummary";
import { ComputersRackList } from "../ComputersRackList";
import { ComputersRackCounts } from "../ComputersRackCounts";
import { ComputerRowVersionFact } from "../../../components/machine/ComputerRowVersionFact";
import { filterRackMachines } from "../computersRackFilter";
import { useProfileStore } from "../../../store/profileStore";
import { TooltipProvider } from "@botiverse/raft-ui";
import { currentTimeMs, trimReadinessAttentionForViewer } from "@botiverse/raft-shared";
import type { ReadinessAttention, ReadinessAttentionItem, ReadinessWaitingGroup } from "@botiverse/raft-shared";
import { RackRowMenu } from "../RackRowMenu";
import { computersRackRememberedKey } from "../computersRackRemembered";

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

// #710 group E: the notice above the Computers list says each thing to do on its own line, the step an outline
// Button right after it, never a dotted run of grey links; past three, one line that shows them.
function attentionMachine(id: string, item: ReadinessAttentionItem): Machine {
  return makeMachine(id, ["claude"], { attention: { count: 1, items: [item], waitingAgents: 0 } } as Partial<Machine>);
}
const VERIFY_ITEM: ReadinessAttentionItem = { code: "verification_required", resource: { kind: "login", key: "shared:claude" }, actor: "computer_owner", action: "verify_account", agentCount: 2 };
const UPDATE_ITEM: ReadinessAttentionItem = { code: "computer_update_available", resource: { kind: "computer" }, actor: "computer_owner", action: "update_computer", agentCount: 1 };
const RUNTIME_ITEM: ReadinessAttentionItem = { code: "runtime_missing", resource: { kind: "runtime", runtime: "codex" }, actor: "computer_owner", action: "fix", agentCount: 1 };

function mountSummary(machines: Machine[], locale?: "zh-cn") {
  useMachineStore.setState({ machines, loading: false, loadStatus: "loaded" } as never);
  return render(<TestIntlProvider locale={locale}><TooltipProvider><ComputersAttentionSummary /></TooltipProvider></TestIntlProvider>);
}

test("Computers notice: each thing to do is its own line, its step an outline Button right after it; no dots", () => {
  const opened: string[] = [];
  const initialOpenProfile = useProfileStore.getState().openProfile;
  useProfileStore.setState({ openProfile: ((_kind: string, id: string) => { opened.push(id); }) as never });
  try {
    const view = mountSummary([attentionMachine("elm", VERIFY_ITEM), attentionMachine("oak", RUNTIME_ITEM)]);
    const lines = screen.getAllByTestId("computers-attention-line");
    assert.equal(lines.length, 2);
    assert.deepEqual(lines.map((line) => line.querySelector("[data-testid='computers-attention-what']")?.textContent), [
      "Claude Code: Account needs verification on machine-elm · 2 agents",
      "Codex CLI not installed on machine-oak · 1 agent",
    ]);
    const actions = screen.getAllByTestId("computers-attention-action");
    assert.deepEqual(actions.map((action) => action.textContent), ["Verify account", "Open"]);
    for (const [index, action] of actions.entries()) {
      assert.ok(action.tagName === "BUTTON" && action.getAttribute("data-slot") !== "text-link", "the step is a Button, not a text link");
      assert.ok(action.parentElement === lines[index], "the step sits on its own thing's line");
      assert.ok(action.previousElementSibling?.getAttribute("data-testid") === "computers-attention-what", "after the words");
      assert.ok(action === lines[index].lastElementChild, "at the line's end");
      assert.ok(action.previousElementSibling?.className.split(" ").includes("flex-1"), "the words take the rest, so the steps line up on the right");
      assert.ok(action.className.split(" ").includes("shrink-0"), "the step never shrinks");
    }
    assert.ok(lines.every((line) => line.className.split(" ").includes("gap-2")), "8px between the words and the step");
    // A dot only inside one thing's phrase (its agent count), never between separate things.
    const outsidePhrases = lines.map((line) => Array.from(line.childNodes).filter((node) => (node as Element).getAttribute?.("data-testid") !== "computers-attention-what").map((node) => node.textContent).join("")).join("");
    assert.equal(outsidePhrases.includes("·"), false, "no dot-joined run");
    assert.equal(view.container.querySelectorAll("[data-testid='computers-attention-what']").length, lines.length, "one phrase per line");
    assert.ok(screen.queryByTestId("computers-attention-filter") === null);
    fireEvent.click(actions[1]!);
    assert.deepEqual(opened, ["oak"], "the step opens that Computer");
  } finally {
    useProfileStore.setState({ openProfile: initialOpenProfile });
  }
});

test("Computers notice: more than three things to do is one line that applies the Needs attention filter", () => {
  mountSummary(["a", "b", "c", "d"].map((id) => attentionMachine(id, RUNTIME_ITEM)));
  assert.equal(screen.getAllByTestId("computers-attention-line").length, 1);
  assert.ok(screen.queryByTestId("computers-attention-action") === null);
  const filter = screen.getByTestId("computers-attention-filter");
  assert.equal(filter.textContent, "4 computers need attention");
  fireEvent.click(filter);
  assert.equal(useComputersRackFilters.getState().status, "attention");
});

test("Computers notice: a viewer who may not see the reason reads who acts and the agents held up in one phrase, no Button", async () => {
  await loadLocaleMessages("zh-cn");
  const attention: ReadinessAttention = { count: 1, items: [{ ...VERIFY_ITEM, actorName: "Olive" }], waitingAgents: 0 };
  mountSummary([makeMachine("oak", ["claude"], { attention: trimReadinessAttentionForViewer(attention, false) } as Partial<Machine>)]);
  const lines = screen.getAllByTestId("computers-attention-line");
  assert.equal(lines.length, 1);
  const phrases = screen.getAllByTestId("computers-attention-what");
  assert.equal(phrases.length, 1, "who acts is inside the one shrinking phrase, not a second span");
  assert.equal(phrases[0]!.textContent, "2 agents can't run on machine-oak · Olive can fix it");
  assert.ok(screen.queryByTestId("computers-attention-action") === null, "no step for a viewer who may not see the reason");
  cleanup();
  // zh: one 处理, not "上：需要处理 · … · 可以处理" (Kirby, #triage:#748).
  mountSummary([makeMachine("oak", ["claude"], { attention: trimReadinessAttentionForViewer(attention, false) } as Partial<Machine>)], "zh-cn");
  assert.equal(screen.getByTestId("computers-attention-what").textContent, "machine-oak 上 2 个 Agent 无法运行 · Olive 可以处理");
});

test("Computers notice: three things to do are three lines with their steps; four are one line", () => {
  mountSummary(["a", "b", "c"].map((id) => attentionMachine(id, RUNTIME_ITEM)));
  assert.equal(screen.getAllByTestId("computers-attention-line").length, 3);
  assert.equal(screen.getAllByTestId("computers-attention-action").length, 3);
  assert.ok(screen.queryByTestId("computers-attention-filter") === null);
  assert.deepEqual(screen.getAllByTestId("computers-attention-what").map((what) => what.textContent), [
    "Codex CLI not installed on machine-a · 1 agent",
    "Codex CLI not installed on machine-b · 1 agent",
    "Codex CLI not installed on machine-c · 1 agent",
  ]);
  cleanup();
  mountSummary(["a", "b", "c", "d"].map((id) => attentionMachine(id, RUNTIME_ITEM)));
  assert.equal(screen.getAllByTestId("computers-attention-line").length, 1);
  assert.ok(screen.queryByTestId("computers-attention-action") === null);
  assert.equal(screen.getByTestId("computers-attention-filter").textContent, "4 computers need attention");
});

// #triage:#748 (Kirby 13c0d710): each thing to do appears once, where it is acted on. The notice keeps only what the
// Computer's own row does not show: an offline Computer (its row says Offline, whose it is, the restart command) and an
// update its row shows ("→ v…" / "Update required", Upgrade or the owner line) are left to the row.
const OFFLINE_ITEM: ReadinessAttentionItem = { code: "computer_offline", resource: { kind: "computer" }, actor: "computer_owner", action: "fix", agentCount: 2 };
const REQUIRED_ITEM: ReadinessAttentionItem = { code: "computer_update_required", resource: { kind: "computer" }, actor: "computer_owner", action: "update_computer", agentCount: 0 };
const TOO_OLD_ITEM: ReadinessAttentionItem = { code: "computer_too_old", resource: { kind: "computer" }, actor: "computer_owner", action: "update_computer", agentCount: 2 };
const OWN_LOGIN_ITEM: ReadinessAttentionItem = { code: "verification_required", resource: { kind: "login", key: "agent:a1" }, actor: "agent_owner", action: "verify_account", agentCount: 1 };
const MODEL_ITEM: ReadinessAttentionItem = { code: "model_unavailable", resource: { kind: "model", key: "shared:claude", model: "m" }, actor: "agent_owner", action: "change_model", agentCount: 1 };
const ENFORCED_GATE = { reason: "computer_version_unsupported", minVersion: "1.0.80", enforcedAt: "2026-11-01T00:00:00.000Z", enforced: true } as const;
const PENDING_GATE = { reason: "computer_version_unsupported", minVersion: "1.0.80", enforcedAt: "2026-12-09T12:00:00.000Z", enforced: false } as const;

function flaggedMachine(id: string, items: ReadinessAttentionItem[], extra: Partial<Machine> = {}, canSeeReason = true): Machine {
  const attention: ReadinessAttention = { count: items.length, items: items.map((item) => ({ ...item, actorName: "Olive" })), waitingAgents: 0 };
  return makeMachine(id, ["claude"], { attention: trimReadinessAttentionForViewer(attention, canSeeReason), ...extra } as Partial<Machine>);
}
const noticeLines = () => screen.queryAllByTestId("computers-attention-what").map((what) => what.textContent);

test("Computers notice: what the row shows is left to the row, for a manager and for anyone else", () => {
  // A manager (who may see the reasons): offline, updates (available, required not yet enforced) are on the rows.
  mountSummary([
    flaggedMachine("off", [OFFLINE_ITEM], { status: "offline", controlledByCurrentUser: true }),
    flaggedMachine("off2", [OFFLINE_ITEM, UPDATE_ITEM], { status: "offline", controlledByCurrentUser: true }),
    flaggedMachine("avail", [UPDATE_ITEM], { controlledByCurrentUser: true }),
    flaggedMachine("req", [REQUIRED_ITEM], { controlledByCurrentUser: true, versionGate: PENDING_GATE, computerVersion: "1.0.70" }),
  ]);
  assert.ok(screen.queryByTestId("computers-attention-summary") === null, "nothing the rows do not already show");
  cleanup();
  // Anyone else (the reasons trimmed away): the same Computers, the row shows each with whose it is.
  mountSummary([
    flaggedMachine("off", [OFFLINE_ITEM], { status: "offline" }, false),
    flaggedMachine("avail", [UPDATE_ITEM], {}, false),
    flaggedMachine("req", [REQUIRED_ITEM], { versionGate: PENDING_GATE, computerVersion: "1.0.70" }, false),
  ]);
  assert.ok(screen.queryByTestId("computers-attention-summary") === null, "nor for a viewer who may not manage them");
});

test("Computers notice: keeps what the row can't show or act on", () => {
  mountSummary([
    flaggedMachine("old", [TOO_OLD_ITEM], { controlledByCurrentUser: true, versionGate: ENFORCED_GATE, computerVersion: "1.0.70" }),
    flaggedMachine("elm", [VERIFY_ITEM], { controlledByCurrentUser: true }),
    flaggedMachine("own", [OWN_LOGIN_ITEM], { controlledByCurrentUser: true }),
  ]);
  assert.deepEqual(noticeLines(), [
    "Computer update required on machine-old · 2 agents",
    "Claude Code: Account needs verification on machine-elm · 2 agents",
    "Account needs verification on machine-own · 1 agent",
  ], "too old (enforced); a shared login's Verify (its usage card has no Verify account button); an agent's own login");
  cleanup();
  mountSummary([flaggedMachine("mod", [MODEL_ITEM], { controlledByCurrentUser: true }), flaggedMachine("unk", [{ ...RUNTIME_ITEM, code: "something_new" }], { controlledByCurrentUser: true })]);
  assert.deepEqual(noticeLines(), ["Claude Code: Model unavailable on machine-mod · 1 agent", "Needs attention on machine-unk · 1 agent"], "a model unavailable, an unknown code");
  cleanup();
  // A viewer who may not see the reasons: too old (enforced) and a runtime missing stay as "can't run · who fixes it".
  mountSummary([
    flaggedMachine("old", [TOO_OLD_ITEM], { versionGate: ENFORCED_GATE, computerVersion: "1.0.70" }, false),
    flaggedMachine("rt", [RUNTIME_ITEM], {}, false),
  ]);
  assert.deepEqual(noticeLines(), [
    "2 agents can't run on machine-old · Olive can update this computer",
    "1 agent can't run on machine-rt · Olive can fix it",
  ]);
  cleanup();
  // Refused at connect for its version: offline, but its row has no reinstall step, so it stays.
  mountSummary([flaggedMachine("refused", [OFFLINE_ITEM], { status: "offline", controlledByCurrentUser: true, computerVersion: null, versionRefusedAt: new Date(currentTimeMs() - 60_000).toISOString() })]);
  assert.deepEqual(noticeLines(), ["Computer offline on machine-refused · 2 agents"]);
  cleanup();
  // Offline but only reconnecting: an agent's login block is not what the row's Offline says, so it stays.
  mountSummary([flaggedMachine("blip", [VERIFY_ITEM], { status: "offline", controlledByCurrentUser: true })]);
  assert.deepEqual(noticeLines(), ["Claude Code: Account needs verification on machine-blip · 2 agents"]);
  cleanup();
  // A raw daemon's row shows no version: its update stays here.
  mountSummary([flaggedMachine("raw", [REQUIRED_ITEM], { isComputer: false, controlledByCurrentUser: true })]);
  assert.equal(noticeLines().length, 1);
  cleanup();
  // Past three lines, the one line counts every Computer needing attention, as the header and the filter it opens do.
  mountSummary([...["e", "f", "g", "h"].map((id) => attentionMachine(id, VERIFY_ITEM)), flaggedMachine("a", [UPDATE_ITEM]), flaggedMachine("b", [OFFLINE_ITEM], { status: "offline" })]);
  assert.equal(screen.getByTestId("computers-attention-filter").textContent, "6 computers need attention");
});

test("Computers notice: with no lines, the header count and the Needs attention filter still find an offline Computer", () => {
  const machines = [
    flaggedMachine("off", [OFFLINE_ITEM], { status: "offline", controlledByCurrentUser: true }),
    makeMachine("fine", ["claude"], { attention: { count: 0, items: [], waitingAgents: 0 } } as Partial<Machine>),
  ];
  useMachineStore.setState({ machines, loading: false, loadStatus: "loaded" } as never);
  render(<TestIntlProvider><MemoryRouter><TooltipProvider><ComputersRackCounts /><ComputersAttentionSummary /></TooltipProvider></MemoryRouter></TestIntlProvider>);
  assert.ok(screen.queryByTestId("computers-attention-summary") === null, "no notice line");
  assert.ok(screen.getByTestId("computers-rack-counts").textContent?.endsWith("1 need attention"), "the header still counts it");
  assert.deepEqual(filterRackMachines(machines, { query: "", status: "attention", runtimes: [] }).map((machine) => machine.id), ["off"], "the Needs attention filter shows it");
});

// #triage:#752: each Computer's waits (waitingByRuntime) are their own lines, naming the runtime and the Computer,
// each with its own end; past three groups one line across the Computers; an older server keeps the one total line.
const HOUR = 3_600_000;
function waitingMachine(id: string, waitingByRuntime: ReadinessWaitingGroup[] | undefined, extra: Partial<Machine> = {}): Machine {
  const waitingAgents = waitingByRuntime?.reduce((sum, group) => sum + group.agentCount, 0) ?? 0;
  const ends = (waitingByRuntime ?? []).flatMap((group) => (group.waitingUntil === undefined ? [] : [group.waitingUntil]));
  const attention: ReadinessAttention = { count: 0, items: [], waitingAgents, ...(ends.length > 0 ? { waitingUntil: Math.min(...ends) } : {}), ...(waitingByRuntime ? { waitingByRuntime } : {}) };
  return makeMachine(id, ["claude", "codex"], { attention, ...extra } as Partial<Machine>);
}
const waitingLineTexts = () => screen.queryAllByTestId("computers-waiting-line").map((line) => line.textContent);

test("Computers notice: one waiting line per Computer and runtime, each with its own end; a whole-Computer wait names only the Computer", async () => {
  await loadLocaleMessages("zh-cn");
  const now = currentTimeMs();
  const machines = () => [
    waitingMachine("elm", [{ runtime: "claude", agentCount: 1, waitingUntil: now + 6.5 * 24 * HOUR }, { runtime: "codex", agentCount: 2 }]),
    waitingMachine("oak", [{ agentCount: 1, waitingUntil: now + 2.5 * HOUR }]),
  ];
  mountSummary(machines());
  assert.deepEqual(waitingLineTexts(), [
    "Claude Code: 1 agent waiting on machine-elm·back in 6d",
    "Codex CLI: 2 agents waiting on machine-elm",
    "1 agent waiting on machine-oak·back in 2h",
  ], "the runtime's display name and the Computer's name; no back-in part without an end");
  cleanup();
  mountSummary(machines(), "zh-cn");
  assert.deepEqual(waitingLineTexts(), [
    "Claude Code：machine-elm 上 1 个 Agent 在等待·6 天后恢复",
    "Codex CLI：machine-elm 上 2 个 Agent 在等待",
    "machine-oak 上 1 个 Agent 在等待·2 小时后恢复",
  ]);
});

test("Computers notice: more than three waiting groups are one line across the Computers, back at the earliest end", () => {
  const now = currentTimeMs();
  mountSummary([
    waitingMachine("elm", [{ runtime: "claude", agentCount: 1, waitingUntil: now + 6.5 * 24 * HOUR }, { runtime: "codex", agentCount: 2 }]),
    waitingMachine("oak", [{ runtime: "codex", agentCount: 1 }, { agentCount: 1, waitingUntil: now + 2.5 * HOUR }]),
  ]);
  assert.deepEqual(waitingLineTexts(), ["5 agents waiting on 2 computers·back in 2h"]);
});

test("Computers notice: an older server's total stays one line; a Computer without groups beside grouped ones is a whole-Computer line", () => {
  const now = currentTimeMs();
  const legacy = (id: string, waitingAgents: number, waitingUntil?: number) =>
    makeMachine(id, ["claude"], { attention: { count: 0, items: [], waitingAgents, ...(waitingUntil ? { waitingUntil } : {}) } } as Partial<Machine>);
  mountSummary([legacy("elm", 3, now + 6.5 * 24 * HOUR), legacy("oak", 1)]);
  assert.deepEqual(waitingLineTexts(), ["4 agents waiting·back in 6d"], "no groups anywhere: today's total line");
  cleanup();
  mountSummary([waitingMachine("elm", [{ runtime: "codex", agentCount: 2 }]), legacy("oak", 3, now + 2.5 * HOUR)]);
  assert.deepEqual(waitingLineTexts(), ["Codex CLI: 2 agents waiting on machine-elm", "3 agents waiting on machine-oak·back in 2h"]);
});

test("Computers notice: waiting lines follow the rack's order, and the remembered line count is the lines drawn", () => {
  useServerStore.setState({ current: { id: "srv-wait" } } as never);
  useAuthStore.setState({ user: { id: "user-wait" } as never });
  const remembered = () => window.localStorage.getItem(computersRackRememberedKey("user-wait", "srv-wait", "attentionLines"));
  try {
    // A Computer needing attention first (the rack's attentionFirst), whatever the server's order.
    const flaggedWaiting = makeMachine("flagged", ["claude"], { attention: { count: 1, items: [RUNTIME_ITEM], waitingAgents: 1, waitingByRuntime: [{ runtime: "claude", agentCount: 1 }] } } as Partial<Machine>);
    mountSummary([waitingMachine("theirs", [{ runtime: "codex", agentCount: 1 }]), flaggedWaiting]);
    assert.deepEqual(waitingLineTexts(), ["Claude Code: 1 agent waiting on machine-flagged", "Codex CLI: 1 agent waiting on machine-theirs"]);
    cleanup();
    // The viewer's own Computer first (the rack's "Mine first"), whatever the server's order; an offline one in the
    // rack's Offline section at the end.
    mountSummary([
      waitingMachine("mine-off", [{ agentCount: 2 }], { ownerUserId: "user-wait", status: "offline" }),
      attentionMachine("a", RUNTIME_ITEM),
      waitingMachine("theirs", [{ runtime: "codex", agentCount: 1 }]),
      waitingMachine("mine", [{ runtime: "claude", agentCount: 1 }], { ownerUserId: "user-wait" }),
    ]);
    assert.deepEqual(waitingLineTexts(), ["Claude Code: 1 agent waiting on machine-mine", "Codex CLI: 1 agent waiting on machine-theirs", "2 agents waiting on machine-mine-off"]);
    const drawn = screen.getAllByTestId("computers-attention-line").length + screen.getAllByTestId("computers-waiting-line").length;
    assert.equal(drawn, 4);
    assert.equal(remembered(), String(drawn), "one thing to do and three waiting lines");
    cleanup();
    mountSummary([attentionMachine("a", RUNTIME_ITEM), ...["b", "c"].map((id) => waitingMachine(id, [{ runtime: "codex", agentCount: 1 }, { runtime: "claude", agentCount: 1 }]))]);
    assert.equal(screen.getAllByTestId("computers-waiting-line").length, 1);
    assert.equal(remembered(), "2", "past three groups the waits are one line");
    cleanup();
    // While the computers load again, a bar in each line it drew.
    useMachineStore.setState({ loading: true } as never);
    render(<TestIntlProvider><TooltipProvider><ComputersAttentionSummary /></TooltipProvider></TestIntlProvider>);
    assert.equal(screen.getByTestId("computers-attention-summary-loading").children.length, 2);
  } finally {
    window.localStorage.removeItem(computersRackRememberedKey("user-wait", "srv-wait", "attentionLines"));
  }
});

test("the row's version chip says the deadline the notice no longer shows: Update by <date>, the full sentence in its tooltip", async () => {
  await loadLocaleMessages("zh-cn");
  const chip = (gate: Machine["versionGate"], locale?: "zh-cn") => {
    cleanup();
    render(<TestIntlProvider locale={locale}><ComputerRowVersionFact machine={makeMachine("req", ["claude"], { versionGate: gate, computerVersion: "1.0.70" })} availableVersion={null} arrowClassName="" chipClassName="" /></TestIntlProvider>);
    return screen.getByTestId("computer-version-chip-req");
  };
  const scheduled = chip(PENDING_GATE);
  assert.equal(scheduled.textContent, "Update by Dec 9");
  assert.match(scheduled.getAttribute("title") ?? "", /^Upgrade soon: from Dec 9, 2026, agents on this computer stop running$/);
  assert.equal(chip(PENDING_GATE, "zh-cn").textContent, "12月9日前更新");
  const undated = chip({ ...PENDING_GATE, enforcedAt: null });
  assert.equal(undated.textContent, "Update required", "no deadline: no date");
  assert.equal(undated.getAttribute("title"), "Upgrade soon");
  assert.equal(chip({ ...PENDING_GATE, enforcedAt: null }, "zh-cn").textContent, "需要更新");
  const enforced = chip(ENFORCED_GATE);
  assert.equal(enforced.textContent, "Update required", "enforced: past its date");
  assert.equal(enforced.getAttribute("title"), "Update required: agents on this Computer have stopped");
});

// #oar-raft:#93: Antigravity participates in background usage polling just like
// other providers, so the Computers list reads its cached usage without
// special-casing manual-only empty cells.

test("an Antigravity cell with nothing read behaves like other background-read providers, and an unsupported Computer stays absent", () => {
  const machine = makeMachine("m1", ["claude", "antigravity"]);
  const missing = { state: "missing", snapshot: null } as const;
  assert.equal(rackRuntimeCell(machine, "antigravity", { antigravity: missing }).kind, "unavailable");
  assert.equal(rackRuntimeCell(machine, "claude", { claude: missing }).kind, "unavailable");
  assert.equal(rackRuntimeCell(machine, "antigravity", null).kind, "unavailable");
  // An older Computer that cannot read Antigravity usage at all: still no cell.
  assert.equal(rackRuntimeCell(machine, "antigravity", { antigravity: { state: "unsupported", snapshot: null } }).kind, "absent");
});

test("the Computers list reads Antigravity's cached usage without refreshing on list mount", async () => {
  const readSpy = vi.spyOn(runtimeAccountUsageClient, "read").mockResolvedValue({ state: "missing", snapshot: null });
  const refreshSpy = vi.spyOn(runtimeAccountUsageClient, "refresh");
  const machines = [makeMachine("m1", ["antigravity", "claude"])];
  function Probe() {
    const map = useRackRuntimeUsages(machines, "s1", () => true);
    return <span data-testid="probe">{JSON.stringify(Object.keys(map.get("m1") ?? {}).sort())}</span>;
  }
  render(<Probe />);
  await waitFor(() => assert.equal(screen.getByTestId("probe").textContent, JSON.stringify(["antigravity", "claude"])));
  assert.deepEqual(readSpy.mock.calls.map((call) => call[2]).sort(), ["antigravity", "claude"]);
  assert.equal(refreshSpy.mock.calls.length, 0, "the list itself never refreshes usage");
});

test("Antigravity and Claude rack cells with nothing read stay plain \"—\" that open no card", () => {
  render(
    <TestIntlProvider>
      <RackUsageCell
        machine={makeMachine("m1", ["antigravity", "claude"])}
        column={{ provider: "antigravity", runtimeId: "antigravity" }}
        results={{ antigravity: { state: "missing", snapshot: null } }}
        serverId="s1"
        className="w-24"
      />
      <RackUsageCell
        machine={makeMachine("m1", ["antigravity", "claude"])}
        column={{ provider: "claude", runtimeId: "claude" }}
        results={{ claude: { state: "missing", snapshot: null } }}
        serverId="s1"
        className="w-24"
      />
    </TestIntlProvider>,
  );
  for (const id of ["rack-usage-m1-antigravity", "rack-usage-m1-claude"]) {
    const trigger = screen.getByTestId(id);
    assert.equal(trigger.getAttribute("data-usage"), "unavailable");
    assert.equal(trigger.getAttribute("aria-haspopup"), null);
  }
});

test("the toolbar's Runtime is a TagFilter: disabled while the computers load, then a tag per runtime, named all together", async () => {
  await import("../../../../tests/helpers/installResizeObserver");
  const { ComputersRackToolbar } = await import("../ComputersRackToolbar");
  useServerStore.setState({ current: { id: "srv-1", slug: "acme", name: "Acme", role: "owner" }, members: [], loadBilling: async () => {} } as never);
  useAuthStore.setState({ user: { id: "user-1" } as never });
  useAgentStore.setState({ agents: [] });
  useMachineStore.setState({ machines: [], loading: true, loadStatus: "loading", computerOperationProgress: {}, loadMachines: async () => {} } as never);
  useComputersRackFilters.setState({ query: "", status: "all", runtimes: ["claude", "codex"], groupBy: "none" });
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <TooltipProvider>
          <ComputersRackToolbar variant="desktop" />
        </TooltipProvider>
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const trigger = () => screen.getByTestId("computers-rack-runtime-trigger");
  // Its runtimes come with the computers: until then it holds its place and can't be opened.
  assert.ok(trigger().hasAttribute("disabled") || trigger().getAttribute("aria-disabled") === "true", "disabled while loading");

  act(() => {
    useMachineStore.setState({ machines: [makeMachine("m1", ["claude", "codex"])], loading: false, loadStatus: "loaded" } as never);
  });
  await waitFor(() => assert.ok(!trigger().hasAttribute("disabled") && trigger().getAttribute("aria-disabled") !== "true", "enabled once loaded"));
  assert.equal(trigger().getAttribute("aria-label"), "Runtime: Claude Code, Codex");
  assert.ok(screen.getByRole("button", { name: "Remove Claude Code" }));
  assert.ok(screen.getByTestId("computers-rack-runtime").hasAttribute("data-active"), "applied: kept in view in the strip");
});
