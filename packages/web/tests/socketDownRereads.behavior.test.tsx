import "./helpers/domSetup";
import assert from "node:assert/strict";

import { act, renderHook } from "@testing-library/react";
import { vi } from "vitest";

import api from "../src/api/client";
import { __resetSocketDowntimeForTests, noteSocketConnected, noteSocketNotConnected, socketDownForMs } from "../src/api/socketDowntime";
import {
  UNREAD_SUMMARY_FOCUS_MIN_INTERVAL_MS,
  useServerUnreadSummaryTriggers,
} from "../src/features/sidebar/hooks/useServerUnreadSummaryTriggers";
import { useAgentStore } from "../src/store/agentStore";
import { useAnnouncementStore } from "../src/store/announcementStore";
import { useChannelStore } from "../src/store/channelStore";
import { SERVER_NOTIFICATION_PREFS_UPDATED_EVENT } from "../src/store/events/notificationPrefsEvents";
import { useInboxStore } from "../src/store/inboxStore";
import { useMachineStore } from "../src/store/machineStore";
import { useMessageStore } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import { createMainLayoutRealtimeBridgeDriver } from "../src/store/socketBridge";
import type { MainLayoutSocketBridgeSocket } from "../src/store/socketBridge";
import { useThreadStore } from "../src/store/threadStore";
import { SOCKET_DOWN_REREAD_AFTER_MS } from "../src/utils/browserRecoveryPolicy";

/**
 * Reconnect admission (#raft-botiverse-deployment:#304): during a deploy a
 * busy server task refuses the socket handshake (503 server_busy). While the
 * socket is down, a page coming back (focus, visible, online) only reconnects
 * it: the HTTP rereads wait for the reconnect's rooms:joined, which reads
 * them anyway. Past SOCKET_DOWN_REREAD_AFTER_MS down (the browser cannot see
 * why the handshake failed) the page reads as it did before. Connected, it
 * reads as before.
 */

const SERVER_ID = "srv-socket-down";

class FakeSocket implements MainLayoutSocketBridgeSocket {
  connected = true;
  readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  emit() { return undefined; }
  on(event: string, handler: (...args: unknown[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    return this;
  }
  off() { return this; }
  onAny() { return this; }
  offAny() { return this; }
  disconnect() { this.connected = false; }
  connect() { this.connected = true; }
  fire(event: string) { for (const handler of this.handlers.get(event) ?? []) handler(); }
}

async function settle() {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

function stubLoaders() {
  const calls: Record<string, number> = {};
  const count = (name: string) => async () => { calls[name] = (calls[name] ?? 0) + 1; };
  const saved = {
    message: { ...useMessageStore.getState() },
    server: { ...useServerStore.getState() },
    machine: { ...useMachineStore.getState() },
    agent: { ...useAgentStore.getState() },
    channel: { ...useChannelStore.getState() },
    thread: { ...useThreadStore.getState() },
    inbox: { ...useInboxStore.getState() },
    announcement: { ...useAnnouncementStore.getState() },
  };
  useMessageStore.setState({ loadUnreadCounts: count("unread"), markCurrentChannelRead: () => { calls.markRead = (calls.markRead ?? 0) + 1; } } as never);
  useServerStore.setState({
    loadSidebarOrder: count("sidebarOrder"),
    loadServers: count("servers"),
    loadMembers: count("members"),
  } as never);
  useMachineStore.setState({ loadMachines: count("machines") } as never);
  useAgentStore.setState({ loadAgents: count("agents"), resetActivitySeq: () => undefined } as never);
  useChannelStore.setState({ loadChannels: count("channels"), loadDMChannels: count("dms") } as never);
  useThreadStore.setState({ loadFollowedThreads: count("followed") } as never);
  useInboxStore.setState({ loadInbox: count("inbox") } as never);
  useAnnouncementStore.setState({ load: count("announcements") } as never);
  return {
    calls,
    restore() {
      useMessageStore.setState(saved.message as never);
      useServerStore.setState(saved.server as never);
      useMachineStore.setState(saved.machine as never);
      useAgentStore.setState(saved.agent as never);
      useChannelStore.setState(saved.channel as never);
      useThreadStore.setState(saved.thread as never);
      useInboxStore.setState(saved.inbox as never);
      useAnnouncementStore.setState(saved.announcement as never);
    },
  };
}

function install(state: { connected: boolean; downForMs: number | null }) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const onLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  const gets: string[] = [];
  const get = vi.spyOn(api, "get").mockImplementation(async (url: string) => {
    gets.push(url);
    return { data: [] } as never;
  });
  const savedCurrent = useServerStore.getState().current;
  useServerStore.setState({ current: { id: SERVER_ID, slug: "d", name: "D", role: "member", plan: "free" } } as never);
  const loaders = stubLoaders();
  localStorage.setItem("slock_access_token", "a");
  localStorage.setItem("slock_refresh_token", "r");
  const socket = new FakeSocket();
  socket.connected = state.connected;
  let reconnects = 0;
  const uninstall = createMainLayoutRealtimeBridgeDriver({
    getSocket: () => socket as never,
    reconnectSocket: () => undefined,
    ensureSocketConnected: () => { reconnects += 1; },
    isSocketConnected: () => state.connected,
    socketDownForMs: () => (state.connected ? null : state.downForMs),
  }).install();
  return {
    calls: loaders.calls,
    gets,
    socket,
    reconnects: () => reconnects,
    restore() {
      uninstall();
      loaders.restore();
      localStorage.clear();
      useServerStore.setState({ current: savedCurrent } as never);
      get.mockRestore();
      vi.useRealTimers();
      if (onLine) Object.defineProperty(navigator, "onLine", onLine);
      else delete (navigator as { onLine?: boolean }).onLine;
    },
  };
}

const REREADS = ["unread", "sidebarOrder", "machines", "agents", "announcements"] as const;
const rereadCounts = (calls: Record<string, number>) => Object.fromEntries(REREADS.map((name) => [name, calls[name] ?? 0]));

async function comeBack(event: "focus" | "online" = "focus") {
  window.dispatchEvent(new window.Event(event));
  vi.advanceTimersByTime(2_000);
  await settle();
}

test("socket down for a moment (a refused reconnect): coming back only reconnects; no rereads, no HTTP", async () => {
  const t = install({ connected: false, downForMs: 20_000 });
  try {
    const before = rereadCounts(t.calls);
    const getsBefore = t.gets.length;
    await comeBack("focus");
    await comeBack("online");
    assert.equal(t.reconnects(), 2, "each signal still asks the socket to reconnect");
    assert.deepEqual(rereadCounts(t.calls), before, "unread, sidebar order, machines, agents, announcements wait for rooms:joined");
    assert.deepEqual(t.gets.slice(getsBefore), [], "nothing read over HTTP (incl. the visible conversations' /messages/sync)");
    assert.equal(t.calls.markRead, 2, "the open channel is still marked read: rooms:joined does not do that");
  } finally {
    t.restore();
  }
});

test("socket down longer than the safety valve: coming back reconnects and rereads, as before the gate", async () => {
  const t = install({ connected: false, downForMs: SOCKET_DOWN_REREAD_AFTER_MS });
  try {
    const before = rereadCounts(t.calls);
    await comeBack("focus");
    assert.equal(t.reconnects(), 1);
    const after = rereadCounts(t.calls);
    for (const name of ["unread", "sidebarOrder", "machines", "agents"] as const) {
      assert.equal(after[name], before[name] + 1, `${name} re-read`);
    }
  } finally {
    t.restore();
  }
});

test("socket connected: focus after the page was hidden still rereads", async () => {
  const t = install({ connected: true, downForMs: null });
  const visibility = vi.spyOn(document, "visibilityState", "get");
  try {
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new window.Event("visibilitychange"));
    await settle();
    const before = rereadCounts(t.calls);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new window.Event("visibilitychange"));
    await comeBack("focus");
    assert.equal(t.reconnects(), 0);
    const after = rereadCounts(t.calls);
    for (const name of ["unread", "sidebarOrder", "machines", "agents"] as const) {
      assert.ok(after[name] > before[name], `${name} re-read`);
    }
    assert.equal(after.machines, before.machines + 1, "visibilitychange + focus in the same burst reload machines once");
    assert.equal(after.agents, before.agents + 1, "visibilitychange + focus in the same burst reload agents once");
  } finally {
    visibility.mockRestore();
    t.restore();
  }
});

test("machine:updated bursts debounce into one reload when visible and defer until visible when hidden", async () => {
  const t = install({ connected: true, downForMs: null });
  const visibility = vi.spyOn(document, "visibilityState", "get");
  try {
    visibility.mockReturnValue("visible");
    const before = t.calls.machines ?? 0;
    const agentsBefore = t.calls.agents ?? 0;
    t.socket.fire("machine:updated");
    t.socket.fire("machine:updated");
    assert.equal(t.calls.machines ?? 0, before, "debounced before 350ms");
    vi.advanceTimersByTime(400);
    await settle();
    assert.equal(t.calls.machines, before + 1, "burst coalesced to one reload");
    assert.equal(t.calls.agents ?? 0, agentsBefore, "machine:updated does not reload agents");

    visibility.mockReturnValue("hidden");
    t.socket.fire("machine:updated");
    vi.advanceTimersByTime(1_000);
    await settle();
    assert.equal(t.calls.machines, before + 1, "hidden page defers machine:updated reload");

    visibility.mockReturnValue("visible");
    document.dispatchEvent(new window.Event("visibilitychange"));
    await settle();
    assert.equal(t.calls.machines, before + 2, "returning visible reloads machines once without double-loading the owed machine:updated");
    assert.equal(t.calls.agents, agentsBefore + 1, "prior machine:updated does not suppress returning-visible agent recovery");
  } finally {
    visibility.mockRestore();
    t.restore();
  }
});

describe("the cross-server unread summary's background triggers", () => {
  let now = 1_000_000;
  let activeIntervals = new Map<number, () => void>();
  let nextIntervalId = 1;
  let visibilityState: DocumentVisibilityState = "visible";

  beforeEach(() => {
    now = 1_000_000;
    activeIntervals = new Map();
    nextIntervalId = 1;
    visibilityState = "visible";
    vi.spyOn(globalThis, "setInterval").mockImplementation(((tick: () => void) => {
      const id = nextIntervalId;
      nextIntervalId += 1;
      activeIntervals.set(id, tick);
      return id;
    }) as never);
    vi.spyOn(globalThis, "clearInterval").mockImplementation(((id: number) => {
      activeIntervals.delete(id);
    }) as never);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibilityState);
    __resetSocketDowntimeForTests();
  });
  afterEach(() => {
    delete (window as { raftDesktop?: unknown }).raftDesktop;
    vi.restoreAllMocks();
    __resetSocketDowntimeForTests();
  });

  const mount = () => {
    let loads = 0;
    const load = () => { loads += 1; };
    const hook = renderHook(() => useServerUnreadSummaryTriggers("user-1", 2, load));
    const tickInterval = () => act(() => {
      for (const tick of [...activeIntervals.values()]) tick();
    });
    const fireFocusAndVisible = () => act(() => {
      window.dispatchEvent(new window.Event("focus"));
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
    return { loads: () => loads, tickInterval, fireFocusAndVisible, unmount: hook.unmount };
  };

  test("connected: interval reads, rapid focus+visibility coalesce under cooldown, and reconnect reads immediately", () => {
    const h = mount();
    try {
      h.fireFocusAndVisible();
      assert.equal(h.loads(), 1, "focus and visibilitychange in the same burst coalesce into one read");

      now += UNREAD_SUMMARY_FOCUS_MIN_INTERVAL_MS - 1_000;
      h.fireFocusAndVisible();
      assert.equal(h.loads(), 1, "focus within the 30s cooldown skips");

      now += 1_000;
      h.fireFocusAndVisible();
      assert.equal(h.loads(), 2, "focus once the 30s cooldown passes reads again");

      h.tickInterval();
      assert.equal(h.loads(), 3, "interval tick still reads while visible");

      // A socket-down skip must not consume the focus cooldown when the socket comes back.
      now += UNREAD_SUMMARY_FOCUS_MIN_INTERVAL_MS;
      noteSocketNotConnected(now);
      h.fireFocusAndVisible();
      assert.equal(h.loads(), 3, "socket down skips");
      noteSocketConnected();
      h.fireFocusAndVisible();
      assert.equal(h.loads(), 4, "a socket that came back reads immediately without waiting another cooldown");
    } finally { h.unmount(); }
  });

  test("hidden page pauses the interval and resumes once visible again", () => {
    const h = mount();
    try {
      assert.equal(activeIntervals.size, 1, "interval runs while visible");
      act(() => {
        visibilityState = "hidden";
        document.dispatchEvent(new window.Event("visibilitychange"));
      });
      assert.equal(activeIntervals.size, 0, "hiding the page clears the interval");

      act(() => { window.dispatchEvent(new window.Event("focus")); });
      assert.equal(h.loads(), 0, "focus while hidden does not read");

      act(() => {
        visibilityState = "visible";
        document.dispatchEvent(new window.Event("visibilitychange"));
      });
      assert.equal(h.loads(), 1, "becoming visible reads once");
      assert.equal(activeIntervals.size, 1, "interval restarts when visible");
    } finally { h.unmount(); }
  });

  test("Desktop serverViews background page pauses polling until onForegroundChange(true)", () => {
    let foreground = false;
    let foregroundListener: ((next: boolean) => void) | null = null;
    (window as { raftDesktop?: unknown }).raftDesktop = {
      serverViews: {
        isForeground: () => foreground,
        onForegroundChange: (handler: (next: boolean) => void) => {
          foregroundListener = handler;
          return () => { foregroundListener = null; };
        },
      },
    };
    const h = mount();
    try {
      assert.equal(activeIntervals.size, 0, "background serverView does not start the interval");
      h.fireFocusAndVisible();
      assert.equal(h.loads(), 0, "background serverView skips focus/visibility reads");

      act(() => {
        foreground = true;
        foregroundListener?.(true);
      });
      assert.equal(h.loads(), 1, "moving to foreground reads once");
      assert.equal(activeIntervals.size, 1, "moving to foreground starts the interval");

      act(() => {
        foreground = false;
        foregroundListener?.(false);
      });
      assert.equal(activeIntervals.size, 0, "moving back behind another serverView clears the interval");
    } finally { h.unmount(); }
  });

  test("socket down: they skip; a notification-prefs change still reads; past the safety valve they read again", () => {
    const h = mount();
    try {
      noteSocketNotConnected(now);
      h.tickInterval();
      h.fireFocusAndVisible();
      assert.equal(h.loads(), 0, "interval, focus and visibility skip while the socket is down");
      act(() => { window.dispatchEvent(new window.Event(SERVER_NOTIFICATION_PREFS_UPDATED_EVENT)); });
      assert.equal(h.loads(), 1, "the user's own prefs change is not a background reread");
      now += SOCKET_DOWN_REREAD_AFTER_MS;
      h.tickInterval();
      assert.equal(h.loads(), 2, "down for 3 minutes: interval reads past safety valve");
      now += UNREAD_SUMMARY_FOCUS_MIN_INTERVAL_MS;
      h.fireFocusAndVisible();
      assert.equal(h.loads(), 3, "down for 3 minutes: focus reads past safety valve");
    } finally { h.unmount(); }
  });
});

test("socket downtime counts from the first time the socket was not connected; retries do not restart it; a connect clears it", () => {
  __resetSocketDowntimeForTests();
  try {
    assert.equal(socketDownForMs(5_000), null, "never asked to connect");
    noteSocketNotConnected(1_000);
    noteSocketNotConnected(3_000);
    assert.equal(socketDownForMs(5_000), 4_000);
    noteSocketConnected();
    assert.equal(socketDownForMs(9_000), null);
  } finally {
    __resetSocketDowntimeForTests();
  }
});
