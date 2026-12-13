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
import { AgentTypingLine } from "../src/components/message/AgentTypingLine";
import { useConversationFailedTurnStore } from "../src/components/message/conversationFailedTurnState";
import { setToastManager } from "../src/components/toastBridge";
import { useAgentStore } from "../src/store/agentStore";
import { useAgentTypingStore } from "../src/store/agentTypingStore";
import { useAppearanceStore } from "../src/store/appearanceStore";
import { useServerStore } from "../src/store/serverStore";
import { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";

const SERVER_ID = "11111111-1111-4111-8111-111111111111";
const CHANNEL_ID = "22222222-2222-4222-8222-222222222222";
const NIKO_ID = "33333333-3333-4333-8333-333333333333";
const BRAM_ID = "44444444-4444-4444-8444-444444444444";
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
