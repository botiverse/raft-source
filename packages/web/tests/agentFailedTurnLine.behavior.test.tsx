import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import {
  AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT,
  AGENT_TURN_FAILED_SOCKET_EVENT,
  FAILED_TURN_NOTICE_FEATURE_FLAG_KEY,
  FAILED_TURN_OUTSIDER_COLLAPSED_CLASS,
  QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY,
} from "@botiverse/raft-shared";
import type { AgentFailedTurnNoticeWire } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import { ABOVE_AGENT_TYPING_LINE_CLASS, AgentTypingLine, AgentTypingListEnd, END_FADE_UNDER_AGENT_TYPING_LINE_CLASS } from "../src/components/message/AgentTypingLine";
import { useConversationFailedTurnStore } from "../src/components/message/conversationFailedTurnState";
import { setToastManager } from "../src/components/toastBridge";
import { useAgentStore } from "../src/store/agentStore";
import { useAgentTypingStore } from "../src/store/agentTypingStore";
import { useAppearanceStore } from "../src/store/appearanceStore";
import { useServerStore } from "../src/store/serverStore";
import { WORKING_ID_SEPARATOR } from "../src/features/channel/chatPanelHelpers";
import { useLiveAgentActivityStore } from "../src/store/liveAgentActivityStore";
import {
  AGENT_STATUS_CHIPS_FLAG_KEY,
  resetServerFeatureFlagsForTests,
  setServerFeatureFlagForTests,
} from "../src/store/serverFeatureFlags";
import type { LiveAgentActivityItem } from "../src/utils/liveAgentActivity";

const SERVER_ID = "11111111-1111-4111-8111-111111111111";
const CHANNEL_ID = "22222222-2222-4222-8222-222222222222";
const NIKO_ID = "33333333-3333-4333-8333-333333333333";
const BRAM_ID = "44444444-4444-4444-8444-444444444444";
const KIRBY_ID = "88888888-8888-4888-8888-888888888888";
const TENNY_ID = "99999999-9999-4999-8999-999999999999";
const TURN_1 = "55555555-5555-4555-8555-555555555555";
const TURN_2 = "66666666-6666-4666-8666-666666666666";

const fixture = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  return {
    get: vi.fn(),
    post: vi.fn(),
    listeners,
    emit(event: string, payload?: unknown) {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
    clearListeners() {
      listeners.clear();
    },
  };
});

vi.mock("../src/api/client", () => ({ default: fixture }));
vi.mock("../src/api/socket", () => ({
  getSocket: () => ({
    connected: true,
    on: (event: string, fn: (payload: unknown) => void) => {
      let set = fixture.listeners.get(event);
      if (!set) {
        set = new Set();
        fixture.listeners.set(event, set);
      }
      set.add(fn);
    },
    off: (event: string, fn: (payload: unknown) => void) => {
      fixture.listeners.get(event)?.delete(fn);
    },
  }),
}));

function makeNotice(overrides: Partial<AgentFailedTurnNoticeWire> = {}): AgentFailedTurnNoticeWire {
  return {
    turnId: TURN_1,
    agentId: NIKO_ID,
    serverId: SERVER_ID,
    channelId: CHANNEL_ID,
    parentMessageId: null,
    failureClass: "TimeoutError",
    resetsAt: null,
    partialOutput: false,
    canRetry: true,
    canManage: false,
    managerDisplayName: "Tao",
    providerName: "Claude",
    runtimeName: "Claude Code",
    createdAt: "2026-12-02T10:00:00.000Z",
    ...overrides,
  };
}

function mountLine(props: { channelId?: string; parentMessageId?: string | null; workingAgentIdKey?: string } = {}) {
  return render(
    <MemoryRouter initialEntries={["/s/raft/channel/22222222-2222-4222-8222-222222222222"]}>
      <TestIntlProvider>
        <AgentTypingLine
          channelId={props.channelId ?? CHANNEL_ID}
          parentMessageId={props.parentMessageId ?? null}
          workingAgentIdKey={props.workingAgentIdKey}
        />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  fixture.get.mockReset();
  fixture.post.mockReset();
  fixture.clearListeners();
  resetServerFeatureFlagsForTests();
  useConversationFailedTurnStore.getState().clear();
  useAgentTypingStore.getState().clear();
  useAppearanceStore.setState({ showLiveAgentActivityBar: true });
  useServerStore.setState({ current: { id: SERVER_ID, slug: "raft", name: "Raft", role: "member" } as never });
  useAgentStore.setState({
    agents: [
      { id: NIKO_ID, name: "niko", displayName: "Niko", avatarUrl: null, status: "active", runtime: "claude", machineId: "m-1" },
      { id: BRAM_ID, name: "bram", displayName: "Bram", avatarUrl: null, status: "active", runtime: "codex", machineId: "m-1" },
    ] as never,
  });
});

afterEach(() => {
  cleanup();
  setToastManager(null);
  resetServerFeatureFlagsForTests();
  useConversationFailedTurnStore.getState().clear();
  useAgentTypingStore.getState().clear();
});

test("#proj-runtime:#139 makes zero requests and renders nothing when failed_turn_notice flag is off", () => {
  setServerFeatureFlagForTests(SERVER_ID, FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, false);
  mountLine();
  expect(fixture.get).not.toHaveBeenCalled();
  expect(screen.queryByTestId("agent-failed-turn-single")).toBeNull();
  expect(screen.queryByTestId("agent-failed-turn-multiple")).toBeNull();
});

test("#proj-runtime:#139 single failed turn shows foreground sentence + Retry, clears on 200, and shows offline/rate-limit toasts on 503/429", async () => {
  setServerFeatureFlagForTests(SERVER_ID, FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, true);
  const toasts: Array<{ title: string; type?: string }> = [];
  setToastManager({ add: (t) => { toasts.push(t); return "t-1"; } });
  fixture.get.mockResolvedValueOnce({ data: { failedTurns: [makeNotice()] } });

  mountLine();

  const single = await screen.findByTestId("agent-failed-turn-single");
  expect(single.textContent).toContain("Niko couldn't reply: Claude didn't answer in time.");
  const retryBtn = screen.getByRole("button", { name: "Retry Niko's reply" });
  expect(retryBtn.textContent).toBe("Retry");

  // 1. Offline 503: keeps notice visible and shows Kirby's offline toast.
  fixture.post.mockRejectedValueOnce({ response: { status: 503, data: { code: "computer_offline" } } });
  fireEvent.click(retryBtn);
  await waitFor(() => {
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.title).toBe("Niko's computer is offline. Retry once it's back.");
  });
  expect(screen.getByTestId("agent-failed-turn-single")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Retry Niko's reply" }).textContent).toBe("Retry");

  // 2. Rate-limited 429: keeps notice visible and shows Kirby's rate-limit toast.
  fixture.post.mockRejectedValueOnce({ response: { status: 429, data: { code: "retry_rate_limited" } } });
  fireEvent.click(screen.getByRole("button", { name: "Retry Niko's reply" }));
  await waitFor(() => {
    expect(toasts).toHaveLength(2);
    expect(toasts[1]!.title).toBe("Niko was retried several times just now. Try again in a few minutes.");
  });
  expect(screen.getByTestId("agent-failed-turn-single")).toBeTruthy();

  // 3. 200 OK: dispatches retry and clears the line immediately.
  fixture.post.mockResolvedValueOnce({ data: { status: "retrying", turnId: TURN_1 } });
  fireEvent.click(screen.getByRole("button", { name: "Retry Niko's reply" }));
  await waitFor(() => {
    expect(screen.queryByTestId("agent-failed-turn-single")).toBeNull();
  });
  expect(fixture.post).toHaveBeenLastCalledWith(`/agents/${NIKO_ID}/failed-turns/${TURN_1}/retry`, {
    channelId: CHANNEL_ID,
    parentMessageId: null,
  });
});

test("#proj-runtime:#139 two failed agents render count button + popover with per-agent rows, alongside typing segment, and live socket clears", async () => {
  setServerFeatureFlagForTests(SERVER_ID, FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, true);
  fixture.get.mockResolvedValueOnce({
    data: {
      failedTurns: [
        makeNotice({ turnId: TURN_1, agentId: NIKO_ID, failureClass: "ProviderConnectionError", canRetry: true }),
        makeNotice({
          turnId: TURN_2,
          agentId: BRAM_ID,
          failureClass: FAILED_TURN_OUTSIDER_COLLAPSED_CLASS,
          canRetry: false,
          canManage: false,
          managerDisplayName: null,
          providerName: null,
          runtimeName: null,
        }),
      ],
    },
  });

  mountLine();

  const trigger = await screen.findByTestId("agent-failed-turn-trigger");
  expect(trigger.textContent).toBe("2 agents couldn't reply");

  // Open popover and verify both rows have their own sentence & action.
  fireEvent.click(trigger);
  const popover = await screen.findByTestId("agent-failed-turn-popover");
  expect(popover.textContent).toContain("Niko couldn't reply: couldn't reach Claude.");
  expect(popover.textContent).toContain("Bram couldn't reply. Its manager can fix it.");
  expect(screen.getByTestId(`failed-turn-retry-${NIKO_ID}`)).toBeTruthy();
  expect(screen.queryByTestId(`failed-turn-retry-${BRAM_ID}`)).toBeNull();

  // Socket clear for Bram drops back down to single notice for Niko.
  act(() => {
    fixture.emit(AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT, {
      agentId: BRAM_ID,
      turnId: TURN_2,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      reason: "agent_replied",
    });
  });
  await waitFor(() => {
    expect(screen.getByTestId("agent-failed-turn-single").textContent).toContain("Niko couldn't reply: couldn't reach Claude.");
  });

  // Socket update for Niko (e.g. manager RuntimeError) renders Retry + View logs.
  act(() => {
    fixture.emit(AGENT_TURN_FAILED_SOCKET_EVENT, makeNotice({
      turnId: TURN_1,
      agentId: NIKO_ID,
      failureClass: "RuntimeError",
      canRetry: true,
      canManage: true,
    }));
  });
  await waitFor(() => {
    expect(screen.getByTestId(`failed-turn-view-logs-${NIKO_ID}`)).toBeTruthy();
  });
});

test("#proj-runtime:#139 quota_exhausted notice disappears automatically when resetsAt passes without waiting for next turn", async () => {
  setServerFeatureFlagForTests(SERVER_ID, FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, true);
  const resetAt = new Date(Date.now() + 120).toISOString();
  fixture.get
    .mockResolvedValueOnce({
      data: {
        failedTurns: [
          makeNotice({
            turnId: TURN_1,
            agentId: NIKO_ID,
            failureClass: "quota_exhausted",
            resetsAt: resetAt,
            canRetry: false,
            canManage: false,
          }),
        ],
      },
    })
    .mockResolvedValueOnce({ data: { failedTurns: [] } });

  mountLine();

  const single = await screen.findByTestId("agent-failed-turn-single");
  expect(single.textContent).toContain("Niko couldn't reply: its usage is used up");

  // As soon as `resetsAt` passes, the notice vanishes immediately on the client timer.
  await waitFor(() => {
    expect(screen.queryByTestId("agent-failed-turn-single")).toBeNull();
  }, { timeout: 2_000 });

  // An already-elapsed quota_exhausted push is ignored rather than flashed on screen.
  act(() => {
    fixture.emit(AGENT_TURN_FAILED_SOCKET_EVENT, makeNotice({
      turnId: TURN_2,
      agentId: BRAM_ID,
      failureClass: "quota_exhausted",
      resetsAt: new Date(Date.now() - 5_000).toISOString(),
      canRetry: false,
      canManage: false,
    }));
  });
  expect(screen.queryByTestId("agent-failed-turn-single")).toBeNull();
});

test("#proj-runtime:#151 quota_exhausted keeps notice visible past resetsAt when quota_reset_auto_resume_v0 is ON until server clears it", async () => {
  setServerFeatureFlagForTests(SERVER_ID, FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, true);
  setServerFeatureFlagForTests(SERVER_ID, QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY, true);
  const now = Date.now();
  const createdAt = new Date(now - 60_000).toISOString();
  const resetAt = new Date(now + 120).toISOString();
  const notice = makeNotice({
    turnId: TURN_1,
    agentId: NIKO_ID,
    failureClass: "quota_exhausted",
    createdAt,
    resetsAt: resetAt,
    canRetry: false,
    canManage: false,
  });
  fixture.get
    .mockResolvedValueOnce({ data: { failedTurns: [notice] } })
    .mockResolvedValueOnce({ data: { failedTurns: [notice] } });

  mountLine();

  const single = await screen.findByTestId("agent-failed-turn-single");
  expect(single.textContent).toContain("continues automatically at");

  // Once resetsAt passes (e.g. during 15s skew buffer or offline Computer wait), notice MUST stay visible
  // and switch to "continuing automatically soon" rather than locally clearing!
  await waitFor(() => {
    expect(screen.getByTestId("agent-failed-turn-single").textContent).toContain("continuing automatically soon");
  }, { timeout: 2_000 });

  // Server socket clear removes it once auto-resume actually dispatches.
  act(() => {
    fixture.emit(AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT, {
      agentId: NIKO_ID,
      turnId: TURN_1,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      reason: "retrying",
    });
  });
  await waitFor(() => {
    expect(screen.queryByTestId("agent-failed-turn-single")).toBeNull();
  });
});

// The status row above the composer as chips (#proj-mobile:#640 option C, flag agent_status_chips_v0):
// flag on, a channel's working line and the failed-turn line share one row that never wraps; flag
// off, the text line exactly as before.
function working(agentId: string, agentName: string): LiveAgentActivityItem {
  return {
    id: `work-${agentId}`, kind: "message", agentId, agentName, agentAvatarUrl: null, text: "Reading the thread",
    context: null, activity: null, createdAt: Date.now(), startedAt: Date.now(), idleSince: null,
  };
}

const CHANNEL_AGENTS = [NIKO_ID, BRAM_ID, KIRBY_ID, TENNY_ID].join(WORKING_ID_SEPARATOR);

function setFlags(chips: boolean) {
  setServerFeatureFlagForTests(SERVER_ID, FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, true);
  setServerFeatureFlagForTests(SERVER_ID, AGENT_STATUS_CHIPS_FLAG_KEY, chips);
}

beforeEach(() => {
  useLiveAgentActivityStore.setState({ items: [] });
});

afterEach(() => {
  useLiveAgentActivityStore.setState({ items: [] });
});

const TWO_FAILED = [
  makeNotice({ turnId: TURN_1, agentId: NIKO_ID, failureClass: "ProviderConnectionError" }),
  makeNotice({ turnId: TURN_2, agentId: BRAM_ID, failureClass: "TimeoutError" }),
];

test("flag off: the failed and working segments stay the wrapping text line, no chip row", async () => {
  setFlags(false);
  fixture.get.mockResolvedValueOnce({ data: { failedTurns: TWO_FAILED } });
  useLiveAgentActivityStore.setState({ items: [working(KIRBY_ID, "Kirby"), working(TENNY_ID, "Tenny")] });

  mountLine({ workingAgentIdKey: CHANNEL_AGENTS });

  const trigger = await screen.findByTestId("agent-failed-turn-trigger");
  expect(screen.queryByTestId("agent-status-chips")).toBeNull();
  expect(trigger.closest("[data-status-chip]")).toBeNull();
  const line = screen.getByTestId("agent-typing-line");
  expect(line.className).toBe("relative min-h-6");
  expect(line.querySelector(".flex-wrap")).not.toBeNull();
  // Today's working segment: the full sentence after a "·".
  expect(screen.getByTestId("agent-typing-trigger").textContent).toBe("2 agents working here");
  expect(line.textContent).toContain("·");
});

test("flag on: two failed agents and two working share one row that never wraps; the working chip shows the summary", async () => {
  setFlags(true);
  fixture.get.mockResolvedValueOnce({ data: { failedTurns: TWO_FAILED } });
  useLiveAgentActivityStore.setState({ items: [working(KIRBY_ID, "Kirby"), working(TENNY_ID, "Tenny")] });

  mountLine({ workingAgentIdKey: CHANNEL_AGENTS });

  const failedChip = await screen.findByTestId("agent-failed-turn-trigger");
  const row = screen.getByTestId("agent-status-chips");
  expect(row.className).toContain("flex-nowrap");
  expect(row.className).not.toContain("flex-wrap ");
  expect(screen.getByTestId("agent-typing-line").className).toBe("relative h-8");
  expect(row.contains(failedChip)).toBe(true);
  expect(failedChip.getAttribute("data-status-chip")).toBe("failed");
  expect(failedChip.className).toContain("bg-warning-soft");
  expect(failedChip.className).toContain("rounded-chip");
  expect(failedChip.className).toContain("h-7");
  expect(failedChip.textContent).toBe("2 agents couldn't reply");

  const workingChip = screen.getByTestId("agent-typing-trigger");
  expect(row.contains(workingChip)).toBe(true);
  expect(workingChip.className).toContain("bg-fill-subtle");
  expect(row.getAttribute("data-working-level")).toBe("short");
  expect(workingChip.textContent).toBe("2 agents working");
  // Its name stays the whole sentence; no "·" between the chips.
  expect(workingChip.getAttribute("aria-label")).toBe("2 agents working here");
  expect(row.textContent).not.toContain("·");

  // The failed chip still opens the list; the working chip still opens Working now.
  fireEvent.click(failedChip);
  const popover = await screen.findByTestId("agent-failed-turn-popover");
  expect(popover.textContent).toContain("Niko couldn't reply: couldn't reach Claude.");
  expect(popover.textContent).toContain("Bram couldn't reply");
  fireEvent.click(workingChip);
  expect(await screen.findByTestId("working-now-list")).toBeTruthy();
});

test("flag on: one failed agent is a chip with its sentence and Retry; Retry still retries and the label opens its row", async () => {
  setFlags(true);
  fixture.get.mockResolvedValueOnce({ data: { failedTurns: [makeNotice()] } });

  mountLine({ workingAgentIdKey: CHANNEL_AGENTS });

  const chip = await screen.findByTestId("agent-failed-turn-single");
  expect(chip.getAttribute("data-status-chip")).toBe("failed");
  expect(chip.textContent).toContain("Niko couldn't reply: Claude didn't answer in time.");
  expect(screen.getByTestId("agent-status-chips").contains(chip)).toBe(true);
  // Nobody works here: no working chip.
  expect(screen.queryByTestId("agent-typing-trigger")).toBeNull();

  fireEvent.click(screen.getByTestId("agent-failed-turn-single-trigger"));
  const popover = await screen.findByTestId("agent-failed-turn-popover");
  expect(popover.textContent).toContain("Niko couldn't reply: Claude didn't answer in time.");

  fixture.post.mockResolvedValueOnce({ data: { status: "retrying", turnId: TURN_1 } });
  const [retry] = screen.getAllByRole("button", { name: "Retry Niko's reply" });
  expect(chip.contains(retry!)).toBe(true);
  fireEvent.click(retry!);
  await waitFor(() => expect(screen.queryByTestId("agent-failed-turn-single")).toBeNull());
  expect(fixture.post).toHaveBeenLastCalledWith(`/agents/${NIKO_ID}/failed-turns/${TURN_1}/retry`, {
    channelId: CHANNEL_ID,
    parentMessageId: null,
  });
});

test("flag on: a channel's working line alone is one chip with the full sentence that opens Working now", async () => {
  setFlags(true);
  fixture.get.mockResolvedValue({ data: { failedTurns: [] } });
  useLiveAgentActivityStore.setState({
    items: [working(NIKO_ID, "Niko"), working(BRAM_ID, "Bram"), working(KIRBY_ID, "Kirby")],
  });

  mountLine({ workingAgentIdKey: CHANNEL_AGENTS });

  const row = await screen.findByTestId("agent-status-chips");
  const chip = screen.getByTestId("agent-typing-trigger");
  expect(row.getAttribute("data-working-level")).toBe("full");
  expect(chip.textContent).toBe("3 agents working here");
  fireEvent.click(chip);
  expect(await screen.findByTestId("working-now-list")).toBeTruthy();
});

test("flag on: a DM's typing alone stays the text line", async () => {
  setFlags(true);
  fixture.get.mockResolvedValue({ data: { failedTurns: [] } });
  const now = Date.now();
  useAgentTypingStore.setState({
    byChannel: {
      [CHANNEL_ID]: [{ agentId: NIKO_ID, callId: "c-1", channelId: CHANNEL_ID, parentMessageId: null, startedAt: now, deadline: now + 60_000 }],
    },
  } as never);

  mountLine();

  const line = await screen.findByTestId("agent-typing-line");
  await waitFor(() => expect(line.hidden).toBe(false));
  expect(screen.queryByTestId("agent-status-chips")).toBeNull();
  expect(line.className).toBe("relative h-6");
  expect(line.textContent).toContain("Niko is typing");
});

const LINE_END = "min-h-7.5 h-[calc(var(--agent-typing-line-height,24px)+6px)]";
const NOTHING_SHOWN = { end: null, height: "", shown: null };
const ROW_SHOWN = { end: LINE_END, height: "32px", shown: "shown" };

/** The list's container as the panels have it: the timeline's end spacer, then the floating line. */
function mountListBottom() {
  return render(
    <MemoryRouter initialEntries={["/s/raft/channel/22222222-2222-4222-8222-222222222222"]}>
      <TestIntlProvider>
        <div data-testid="list-host">
          <AgentTypingListEnd channelId={CHANNEL_ID} parentMessageId={null} workingAgentIdKey={CHANNEL_AGENTS} />
          <AgentTypingLine channelId={CHANNEL_ID} parentMessageId={null} workingAgentIdKey={CHANNEL_AGENTS} />
        </div>
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

/** What places the list's end, Back to bottom and the end fade: the end spacers, the row's height variable, the peer's mark. */
function listBottomGeometry() {
  const host = screen.getByTestId("list-host");
  const end = screen.queryByTestId("agent-typing-list-end");
  const peer = screen.getByTestId("agent-typing-line").parentElement!;
  return {
    end: end ? end.className : null,
    height: host.style.getPropertyValue("--agent-typing-line-height"),
    shown: peer.getAttribute("data-agent-typing"),
  };
}

test("flag on: the chip row floats, and the list's end grows by its height only while it shows (scheme A); Back to bottom, select mode's inset and the fade clear it", async () => {
  setFlags(true);
  fixture.get.mockResolvedValueOnce({ data: { failedTurns: [] } });
  mountListBottom();

  const line = screen.getByTestId("agent-typing-line");
  await waitFor(() => expect(fixture.get).toHaveBeenCalled());
  // Nothing shows: no line spacer, no height, no mark, so the list's end, the inset and the fade are as without hints.
  expect(line.hidden).toBe(true);
  expect(listBottomGeometry()).toEqual(NOTHING_SHOWN);
  expect(ABOVE_AGENT_TYPING_LINE_CLASS).not.toContain("agent-status-reserve");

  act(() => { fixture.emit(AGENT_TURN_FAILED_SOCKET_EVENT, makeNotice()); });
  const chip = await screen.findByTestId("agent-failed-turn-single");
  expect(line.hidden).toBe(false);
  // The row shows: the inset and the fade take its 32px, and the list's end grows by it (and 6px), so
  // the last message can be scrolled clear of the row.
  await waitFor(() => expect(listBottomGeometry()).toEqual(ROW_SHOWN));
  // Only the chips take the pointer: the strip beside them leaves the last message clickable.
  const peer = line.parentElement!;
  expect(peer.className).toContain("pointer-events-none");
  expect(screen.getByTestId("agent-status-chips").className).not.toContain("pointer-events-auto");
  expect(chip.className).toContain("pointer-events-auto");

  act(() => {
    useLiveAgentActivityStore.setState({ items: [working(KIRBY_ID, "Kirby"), working(TENNY_ID, "Tenny")] });
  });
  await screen.findByTestId("agent-typing-trigger");
  expect(listBottomGeometry()).toEqual(ROW_SHOWN);

  act(() => {
    useLiveAgentActivityStore.setState({ items: [] });
    fixture.emit(AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT, {
      agentId: NIKO_ID, turnId: TURN_1, channelId: CHANNEL_ID, parentMessageId: null, reason: "agent_replied",
    });
  });
  await waitFor(() => expect(line.hidden).toBe(true));
  expect(listBottomGeometry()).toEqual(NOTHING_SHOWN);
});

test("the mention card takes no room at the list's end, and while it floats it covers the row: the row goes, its room stays (one hint at a time)", async () => {
  setFlags(true);
  fixture.get.mockResolvedValueOnce({ data: { failedTurns: [] } });
  mountListBottom();
  await waitFor(() => expect(fixture.get).toHaveBeenCalled());
  // No card spacer at all: the card is a pure float (artin 689f3625).
  expect(screen.queryByTestId("composer-float-list-end")).toBeNull();
  act(() => { fixture.emit(AGENT_TURN_FAILED_SOCKET_EVENT, makeNotice()); });
  await waitFor(() => expect(listBottomGeometry()).toEqual(ROW_SHOWN));
  // While the card floats, the list's container carries its mark (composerFloatingCard.ts); the row is
  // then invisible (not drawn, not in the accessibility tree); its room stays, so the card coming or
  // going doesn't move the list (as the App, mobile#6892).
  const peer = screen.getByTestId("agent-typing-line").parentElement!;
  expect(peer.className.split(/\s+/)).toContain("[[data-composer-float-card]_&]:invisible");
  expect(screen.getByTestId("agent-typing-list-end").className).not.toContain("data-composer-float-card");
  // Back to bottom clears the card instead of the row, and the end fade drops the row's band.
  expect(ABOVE_AGENT_TYPING_LINE_CLASS).toContain("[[data-composer-float-card]_&]:peer-data-[agent-typing=shown]/agent-typing:[--message-list-bottom-inset:calc(var(--select-mode-reserve,0px)+var(--composer-float-height,0px))]");
  expect(END_FADE_UNDER_AGENT_TYPING_LINE_CLASS).toContain("[[data-composer-float-card]_&]:peer-data-[agent-typing=shown]/agent-typing:h-[calc(var(--spacing-timeline-section)-(--spacing(2)))]");
});

test("flag on: the chips' touch areas grow up from the row's bottom edge, never down into the composer", async () => {
  setFlags(true);
  fixture.get.mockResolvedValueOnce({ data: { failedTurns: [] } });
  mountListBottom();
  await waitFor(() => expect(fixture.get).toHaveBeenCalled());
  act(() => { fixture.emit(AGENT_TURN_FAILED_SOCKET_EVENT, makeNotice()); });
  await screen.findByTestId("agent-failed-turn-single");
  act(() => { useLiveAgentActivityStore.setState({ items: [working(KIRBY_ID, "Kirby")] }); });
  const workingChip = await screen.findByTestId("agent-typing-trigger");
  const row = screen.getByTestId("agent-status-chips");
  const buttons = [...row.querySelectorAll("button")];
  expect(buttons.length).toBeGreaterThanOrEqual(3);
  expect(buttons).toContain(workingChip);
  for (const button of buttons) {
    expect(button.className).toContain("pointer-coarse:after:bottom-[calc(50%-16px)]");
    expect(button.className).not.toMatch(/(^|\s)pointer-coarse:after:(top-1\/2|-translate-y-1\/2)(\s|$)/);
  }
});

/**
 * A layout for jsdom: 7px per character, a chip's faces, padding and border 40px, the row as wide as
 * `rowWidth`; and a ResizeObserver the test fires by hand (jsdom has neither).
 */
function stubLayout(rowWidth: () => number) {
  const textWidth = (el: Element) => (el.textContent ?? "").length * 7;
  const isChip = (el: Element) => el.hasAttribute("data-status-chip") || el.getAttribute("data-testid") === "agent-typing-trigger";
  const width = (el: Element) => (el.getAttribute("data-testid") === "agent-status-chips" ? rowWidth() : textWidth(el) + (isChip(el) ? 40 : 0));
  const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return { width: width(this), height: 28, top: 0, left: 0, right: width(this), bottom: 28, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
  const client = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return width(this);
  });
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
    return textWidth(this);
  });
  const callbacks = new Set<() => void>();
  vi.stubGlobal("ResizeObserver", class {
    private readonly fire: () => void;
    constructor(callback: () => void) { this.fire = callback; }
    observe() { callbacks.add(this.fire); }
    unobserve() {}
    disconnect() { callbacks.delete(this.fire); }
  });
  return {
    resize: () => { for (const fire of [...callbacks]) fire(); },
    restore: () => { rect.mockRestore(); client.mockRestore(); scroll.mockRestore(); vi.unstubAllGlobals(); },
  };
}

test("flag on: the working chip steps down to faces and the count when the row is tight, and back up when it widens", async () => {
  setFlags(true);
  let rowWidth = 300;
  const layout = stubLayout(() => rowWidth);
  try {
    fixture.get.mockResolvedValueOnce({ data: { failedTurns: TWO_FAILED } });
    useLiveAgentActivityStore.setState({ items: [working(KIRBY_ID, "Kirby"), working(TENNY_ID, "Tenny")] });

    mountLine({ workingAgentIdKey: CHANNEL_AGENTS });
    await screen.findByTestId("agent-failed-turn-trigger");
    const row = screen.getByTestId("agent-status-chips");

    // Failed chip 23 chars (161 + 40) + working chrome 40 + "2 agents working" 112 = 353 > 300.
    act(() => layout.resize());
    await waitFor(() => expect(row.getAttribute("data-working-level")).toBe("count"));
    const chip = screen.getByTestId("agent-typing-trigger");
    expect(chip.textContent).toBe("2");
    expect(chip.className).toContain("shrink-0");
    expect(chip.getAttribute("aria-label")).toBe("2 agents working here");

    rowWidth = 400;
    act(() => layout.resize());
    await waitFor(() => expect(row.getAttribute("data-working-level")).toBe("short"));
    expect(screen.getByTestId("agent-typing-trigger").textContent).toBe("2 agents working");
  } finally {
    layout.restore();
  }
});

test("flag on: alone, the working chip steps from its sentence to the summary to the count", async () => {
  setFlags(true);
  let rowWidth = 400;
  const layout = stubLayout(() => rowWidth);
  try {
    fixture.get.mockResolvedValue({ data: { failedTurns: [] } });
    useLiveAgentActivityStore.setState({ items: [working(NIKO_ID, "Niko"), working(BRAM_ID, "Bram"), working(KIRBY_ID, "Kirby")] });

    mountLine({ workingAgentIdKey: CHANNEL_AGENTS });
    const row = await screen.findByTestId("agent-status-chips");
    // "3 agents working here" 147 + 40 = 187.
    act(() => layout.resize());
    await waitFor(() => expect(row.getAttribute("data-working-level")).toBe("full"));
    rowWidth = 170; // "3 agents working" 112 + 40 = 152 fits, the sentence does not.
    act(() => layout.resize());
    await waitFor(() => expect(row.getAttribute("data-working-level")).toBe("short"));
    rowWidth = 120;
    act(() => layout.resize());
    await waitFor(() => expect(row.getAttribute("data-working-level")).toBe("count"));
    expect(screen.getByTestId("agent-typing-trigger").textContent).toBe("3");
  } finally {
    layout.restore();
  }
});
