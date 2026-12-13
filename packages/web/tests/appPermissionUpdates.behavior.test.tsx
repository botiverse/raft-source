import assert from "node:assert/strict";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { TestIntlProvider } from "./helpers/intl";
import api from "../src/api/client";
import { useAppPermissionUpdates, notifyAppPermissionUpdatesChanged } from "../src/components/layout/useAppPermissionUpdates";
import { usePendingJointInvites, notifyPendingJointInvitesChanged } from "../src/components/layout/usePendingJointInvites";
import { useSeatJoinBlocks, notifySeatJoinBlocksChanged } from "../src/components/layout/useSeatJoinBlocks";
import {
  USAGE_LIMIT_FOCUS_COOLDOWN_MS,
  useUsageLimitAttention,
} from "../src/components/layout/useUsageLimitAttention";
import { useSystemNotifications } from "../src/components/layout/useSystemNotifications";
import { useServerStore } from "../src/store/serverStore";
import { useAuthStore } from "../src/store/authStore";
import { useAgentStore } from "../src/store/agentStore";
import { useMachineStore } from "../src/store/machineStore";
import { useChannelStore } from "../src/store/channelStore";
import { PRO_SEAT_ADD_FEATURE_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import type { ReactNode } from "react";
import { vi } from "vitest";
import { PINGED_LIST_FOCUS_COOLDOWN_MS, PINGED_LIST_SAFETY_POLL_MS } from "../src/utils/visiblePoll";

const originalGet = api.get;
afterEach(() => {
  cleanup(); api.get = originalGet;
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useAgentStore.setState(useAgentStore.getInitialState(), true);
  useMachineStore.setState(useMachineStore.getInitialState(), true);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
});

test("permission attention drops obsolete Server/user responses and clears on successful approval", async () => {
  const pending: Array<(response: { data: { count: number } }) => void> = [];
  const servers: string[] = [];
  api.get = ((_url: string, config: { headers: { "X-Server-Id": string } }) => {
    servers.push(config.headers["X-Server-Id"]);
    return new Promise((resolve) => pending.push(resolve));
  }) as typeof api.get;
  const hook = renderHook(({ server, user, manage }) => useAppPermissionUpdates(server, user, manage), {
    initialProps: { server: "a", user: "one", manage: true },
  });
  hook.rerender({ server: "b", user: "one", manage: true });
  await act(async () => pending[0]!({ data: { count: 8 } }));
  assert.equal(hook.result.current, 0);
  await act(async () => pending[1]!({ data: { count: 2 } }));
  assert.equal(hook.result.current, 2);
  await act(async () => notifyAppPermissionUpdatesChanged("a"));
  assert.equal(pending.length, 2, "another Server's approval does not refresh this one");
  await act(async () => notifyAppPermissionUpdatesChanged("b"));
  await act(async () => pending[2]!({ data: { count: 0 } }));
  assert.equal(hook.result.current, 0);
  hook.rerender({ server: "b", user: "two", manage: true });
  hook.rerender({ server: "b", user: "two", manage: false });
  await act(async () => pending[3]!({ data: { count: 9 } }));
  assert.equal(hook.result.current, 0, "a late manager response cannot survive permission loss");
  assert.deepEqual(servers, ["a", "b", "b", "b"]);
});

test("permission attention cools down un-pinged returns for 60s, pays hidden pings immediately on show, and respects Desktop foregroundOnly", async () => {
  let clock = 1_000_000;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
  let count = 1;
  let reads = 0;
  api.get = (async () => { reads += 1; return { data: { count } }; }) as typeof api.get;
  let state: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  try {
    const hook = renderHook(() => useAppPermissionUpdates("a", "one", true));
    await waitFor(() => assert.equal(hook.result.current, 1));
    assert.equal(reads, 1);

    // Hide + show within 60s without a ping: cooled down, no refetch.
    count = 0;
    state = "hidden";
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    clock += 10_000;
    state = "visible";
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    assert.equal(reads, 1, "un-pinged show within 60s cooldown does not refetch");

    // Hide + WS ping while hidden + show within 60s: owed ping bypasses cooldown immediately.
    state = "hidden";
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    await act(async () => { notifyAppPermissionUpdatesChanged("a"); });
    assert.equal(reads, 1, "a hidden page does not refetch on ping");
    clock += 5_000;
    state = "visible";
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    await waitFor(() => assert.equal(hook.result.current, 0));
    assert.equal(reads, 2, "owed ping pays immediately on show even within 60s");

    // Hide + advance past 60s + show without a ping: safety refresh runs once.
    count = 3;
    state = "hidden";
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    clock += PINGED_LIST_FOCUS_COOLDOWN_MS;
    state = "visible";
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    await waitFor(() => assert.equal(hook.result.current, 3));
    assert.equal(reads, 3, "show after 60s cooldown refreshes once");

    hook.unmount();
    clock += PINGED_LIST_FOCUS_COOLDOWN_MS;
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    assert.equal(reads, 3, "an unmounted hook stops listening");
  } finally {
    nowSpy.mockRestore();
    // Drop the own property: the jsdom getter on Document.prototype answers again.
    delete (document as { visibilityState?: unknown }).visibilityState;
  }
});

test("joint-invites and seat-join-blocks obey 60s return cooldown, Desktop foregroundOnly, and immediate WS ping", async () => {
  type BridgeHost = { raftDesktop?: unknown };
  let clock = 2_000_000;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
  let visibility: DocumentVisibilityState = "visible";
  let foreground = false;
  const fgHandlers = new Set<(value: boolean) => void>();
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  (window as BridgeHost).raftDesktop = {
    serverViews: {
      isForeground: () => foreground,
      onForegroundChange: (handler: (value: boolean) => void) => {
        fgHandlers.add(handler);
        return () => fgHandlers.delete(handler);
      },
    },
  };
  const calls: string[] = [];
  api.get = (async (url: string) => {
    calls.push(url);
    return { data: url === "/channels/joint-invites" ? { invites: [] } : { blocks: [] } };
  }) as typeof api.get;
  const server = { id: "srv-fg", slug: "fg", name: "FG", role: "owner", plan: "pro" };
  useServerStore.setState({ servers: [server], current: server } as never);
  setServerFeatureFlagForTests("srv-fg", PRO_SEAT_ADD_FEATURE_FLAG_KEY, true);
  try {
    const hook = renderHook(() => ({
      invites: usePendingJointInvites(),
      blocks: useSeatJoinBlocks(),
    }));
    await act(async () => { await Promise.resolve(); });
    assert.equal(calls.length, 0, "behind Desktop serverView makes zero mount reads");

    // Bring to front: pays owed mount reads once each.
    foreground = true;
    await act(async () => { for (const h of fgHandlers) h(true); });
    await waitFor(() => assert.equal(calls.length, 2));

    // Rapid hide/show within 60s: zero reads.
    visibility = "hidden";
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    clock += 10_000;
    visibility = "visible";
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    assert.equal(calls.length, 2, "un-pinged show within 60s skips both endpoints");

    // WS pings while visible bypass cooldown immediately.
    await act(async () => {
      notifyPendingJointInvitesChanged("srv-fg");
      notifySeatJoinBlocksChanged("srv-fg");
    });
    await waitFor(() => assert.equal(calls.length, 4));

    // Advance past 60s + hide/show: refreshes once each.
    visibility = "hidden";
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    clock += PINGED_LIST_FOCUS_COOLDOWN_MS;
    visibility = "visible";
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
    await waitFor(() => assert.equal(calls.length, 6));
    hook.unmount();
  } finally {
    nowSpy.mockRestore();
    resetServerFeatureFlagsForTests();
    delete (window as BridgeHost).raftDesktop;
    delete (document as { visibilityState?: unknown }).visibilityState;
  }
});

test("existing notification center carries the permission review action directly to installed Apps", async () => {
  useAuthStore.setState({ user: { id: "manager" }, initialized: true } as never);
  useServerStore.setState({ current: { id: "scope", slug: "team", name: "Team", role: "owner", plan: "pro" }, loading: false } as never);
  useAgentStore.setState({ agents: [], loading: false } as never);
  useMachineStore.setState({ machines: [], loading: false } as never);
  let count = 1;
  api.get = (async (url: string) => ({ data: url === "/integrations/permission-updates" ? { count } : { invites: [] } })) as typeof api.get;
  const wrapper = ({ children }: { children: ReactNode }) => <TestIntlProvider><MemoryRouter initialEntries={["/s/team/chat"]}>{children}</MemoryRouter></TestIntlProvider>;
  const hook = renderHook(() => ({ notifications: useSystemNotifications(), location: useLocation() }), { wrapper });
  await waitFor(() => assert.ok(hook.result.current.notifications.some((entry) => entry.id === "app-permission-updates")));
  const notice = hook.result.current.notifications.find((entry) => entry.id === "app-permission-updates")!;
  assert.equal(notice.title, "App permissions need review");
  act(() => notice.action!.onClick());
  // The installed Apps are on the Apps page now (#proj-apps task #22).
  assert.equal(hook.result.current.location.pathname, "/s/team/apps");
  assert.equal(hook.result.current.location.search, "?permission_updates=1");
  count = 0;
  await act(async () => notifyAppPermissionUpdatesChanged("scope"));
  await waitFor(() => assert.ok(!hook.result.current.notifications.some((entry) => entry.id === "app-permission-updates")));
});

// #431 request cut: the usage-limit card's read (GET system-notifications-v2)
// runs every 5 minutes while the page is visible, not every minute; a focus
// or show within USAGE_LIMIT_FOCUS_COOLDOWN_MS of the last read does not read
// again; a Raft Desktop server page staged behind the one in front reads
// nothing until it is brought to the front.
describe("usage-limit attention polling", () => {
  type BridgeHost = { raftDesktop?: unknown };
  const fixture = { reads: 0, lastUrl: "" };
  let visibility: DocumentVisibilityState = "visible";

  function setVisibility(next: DocumentVisibilityState) {
    visibility = next;
    document.dispatchEvent(new window.Event("visibilitychange"));
  }

  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    fixture.reads = 0;
    fixture.lastUrl = "";
    api.get = (async (url: string) => {
      fixture.reads += 1;
      fixture.lastUrl = url;
      return { data: { contractVersion: "", notifications: [], unseenCount: 0 } };
    }) as typeof api.get;
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    const server = { id: "server-1", slug: "s", name: "S", role: "owner", plan: "pro" };
    useServerStore.setState({ servers: [server], current: server } as never);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    delete (window as BridgeHost).raftDesktop;
    // Drop the own property: the jsdom getter on Document.prototype answers again.
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  test("visible: one read on mount, then one every 5 minutes", async () => {
    renderHook(() => useUsageLimitAttention());
    await advance(0);
    assert.equal(fixture.reads, 1, "mount read");
    await advance(PINGED_LIST_SAFETY_POLL_MS - 1_000);
    assert.equal(fixture.reads, 1, "no read before 5 minutes (was every 60 s)");
    await advance(2_000);
    assert.equal(fixture.reads, 2);
  });

  test("focus within the cooldown of the last read does not read; after it, one read", async () => {
    renderHook(() => useUsageLimitAttention());
    await advance(0);
    await advance(10_000);
    window.dispatchEvent(new window.Event("focus"));
    await advance(0);
    assert.equal(fixture.reads, 1, "focus 10 s after the mount read: no read");
    await advance(USAGE_LIMIT_FOCUS_COOLDOWN_MS);
    window.dispatchEvent(new window.Event("focus"));
    await advance(0);
    assert.equal(fixture.reads, 2, "focus after the cooldown: one read");
  });

  test("hidden then shown: no reads while hidden, one on show once the cooldown passed", async () => {
    renderHook(() => useUsageLimitAttention());
    await advance(0);
    setVisibility("hidden");
    await advance(PINGED_LIST_SAFETY_POLL_MS * 3);
    assert.equal(fixture.reads, 1, "paused while hidden");
    setVisibility("visible");
    await advance(0);
    assert.equal(fixture.reads, 2, "one read on show");
  });

  test("Raft Desktop: a server page behind the front one does not read; brought to the front, it reads once", async () => {
    let foreground = false;
    const handlers = new Set<(value: boolean) => void>();
    (window as BridgeHost).raftDesktop = {
      serverViews: {
        isForeground: () => foreground,
        onForegroundChange: (handler: (value: boolean) => void) => {
          handlers.add(handler);
          return () => handlers.delete(handler);
        },
      },
    };
    renderHook(() => useUsageLimitAttention());
    await advance(0);
    assert.equal(fixture.reads, 0, "behind: no mount read");
    await advance(PINGED_LIST_SAFETY_POLL_MS * 2 + 1_000);
    window.dispatchEvent(new window.Event("focus"));
    await advance(0);
    assert.equal(fixture.reads, 0, "behind: no poll or focus reads");
    foreground = true;
    for (const handler of handlers) handler(true);
    await advance(0);
    assert.equal(fixture.reads, 1, "to the front: one read");
  });

  test("switching Server reads the new one at once and carries no cooldown over", async () => {
    let foreground = true;
    const handlers = new Set<(value: boolean) => void>();
    (window as BridgeHost).raftDesktop = {
      serverViews: {
        isForeground: () => foreground,
        onForegroundChange: (handler: (value: boolean) => void) => {
          handlers.add(handler);
          return () => handlers.delete(handler);
        },
      },
    };
    renderHook(() => useUsageLimitAttention());
    await advance(0);
    assert.equal(fixture.reads, 1, "first Server's mount read");
    foreground = false;
    const other = { id: "server-2", slug: "t", name: "T", role: "owner", plan: "pro" };
    await act(async () => { useServerStore.setState({ current: other } as never); });
    await advance(0);
    assert.equal(fixture.reads, 1, "second Server, page behind: no read yet");
    foreground = true;
    for (const handler of handlers) handler(true);
    await advance(0);
    assert.equal(fixture.reads, 2, "brought to the front within 60 s of the first Server's read: reads at once");
    assert.equal(fixture.lastUrl, "/servers/server-2/system-notifications-v2");
  });
});
