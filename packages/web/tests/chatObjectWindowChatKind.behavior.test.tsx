/**
 * Chat object windows (`kind: "chat"`, #proj-workspace:#377 PR 2):
 * - Sidebar Cmd/Ctrl-click (rejecting Alt / Shift / wrong-platform modifier) & context menu
 * - Flag-off & non-Desktop zero behavior / DOM change
 * - Direction-A 36px ObjectWindowFrameBar (IconTile sm vs AvatarSlot/LoungeAvatar), OS window title
 * - Non-duplicated ChatPanel header + Open in main window replacing Expand
 * - Side-card portal isolation from MainLayout ChannelSideArea
 * - Built-in right thread pane opening/closing locally without mutating threadStore, preserved on Open in main window
 * - Escape not closing the Chat object window
 */
import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { vi } from "vitest";

vi.mock("../src/api/socket", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/socket")>();
  const socket = { on: () => socket, off: () => socket, emit: () => socket, connected: false };
  return {
    ...actual,
    getSocket: () => socket,
    connectSocket: () => {},
    disconnectSocket: () => {},
  };
});

const { default: api } = await import("../src/api/client");
const { useAgentStore } = await import("../src/store/agentStore");
import type { Agent } from "../src/store/agentStore";
const { useAuthStore } = await import("../src/store/authStore");
import type { User } from "../src/store/authStore";
const { useChannelStore } = await import("../src/store/channelStore");
import type { Channel } from "../src/store/channelStore";
const { DEFAULT_SIDEBAR_ORDER } = await import("../src/store/events/serverEvents");
const { useMessageStore } = await import("../src/store/messageStore");
import type { Message } from "../src/store/messageStore";
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { AGENT_LOUNGE_FLAG_KEY, CHAT_OBJECT_WINDOW_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { useThreadStore } = await import("../src/store/threadStore");
const { TestIntlProvider } = await import("./helpers/intl");
const { setToastManager } = await import("../src/components/toastBridge");
const { en } = await import("../src/i18n/messages/en");
const { zhCn } = await import("../src/i18n/messages/zh-cn");
const { zhTw } = await import("../src/i18n/messages/zh-tw");
const { ja } = await import("../src/i18n/messages/ja");
const { ko } = await import("../src/i18n/messages/ko");
const { es } = await import("../src/i18n/messages/es");
const { ptBr } = await import("../src/i18n/messages/pt-br");
const { ru } = await import("../src/i18n/messages/ru");
const { default: ChannelSideArea, useSideSections } = await import("../src/components/task/ChannelSideArea");
const { useChannelSideCardStore } = await import("../src/store/channelSideCardStore");
const { requestChannelNavigation, setChannelSwitchInterceptor } = await import("../src/navigation/channelSwitchGuard");
const { Sidebar } = await import("../src/features/sidebar/Sidebar");
const {
  MAX_OBJECT_WINDOWS,
  ObjectWindowsHost,
  chatNewWindowShortcutMessageId,
  closeObjectWindow,
  formatChatWindowTitle,
  isChatNewWindowClick,
  registerObjectWindowServerLayout,
} = await import("../src/features/objectWindows");
const { ChatObjectWindows } = await import("../src/features/objectWindows/ChatObjectWindows");
const { openChatInWindow, replaceChatWindow } = await import("../src/features/objectWindows/chatWindowOpening");
const { resetObjectWindowsForTests, useObjectWindowStore } = await import("../src/features/objectWindows/objectWindowStore");

type ChildWindow = Window & typeof globalThis;
type BridgeHost = { raftDesktop?: unknown };

const originalApi = { get: api.get, post: api.post, put: api.put, patch: api.patch, delete: api.delete };
const originalOpenDM = useChannelStore.getState().openDM;
const originalOpenLounge = useChannelStore.getState().openLounge;
const originalEnsureChannel = useChannelStore.getState().ensureChannel;
const originalMatchMedia = window.matchMedia;
const createdWindows: ChildWindow[] = [];

const ALICE_MEMBER = {
  id: "user-alice",
  name: "alice",
  displayName: "Alice",
  avatarUrl: null,
  role: "member" as const,
};

const NOVA_AGENT = {
  id: "agent-nova",
  name: "nova",
  displayName: "Nova",
  status: "active",
  createdAt: "2026-11-22T00:00:00.000Z",
} as Agent;

const BOLT_AGENT = {
  id: "agent-bolt",
  name: "bolt",
  displayName: "Bolt",
  status: "active",
  assistantOwnerUserId: "user-me",
  createdAt: "2026-11-22T00:00:00.000Z",
} as Agent;

function makeChannel(overrides: Partial<Channel>): Channel {
  return {
    id: "ch-1",
    serverId: "server-1",
    name: "general",
    description: "Team updates",
    type: "channel",
    joined: true,
    activityMuteSupported: false,
    createdAt: "2026-11-22T00:00:00.000Z",
    ...overrides,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    channelId: "ch-1",
    seq: 1,
    content: "hello object window",
    senderType: "user",
    senderId: "user-alice",
    senderName: "Alice",
    messageType: "chat",
    createdAt: "2026-11-22T12:00:00.000Z",
    reactions: [],
    ...overrides,
  };
}

const GENERAL_CH = makeChannel({ id: "ch-1", name: "general", description: "Team updates", type: "channel" });
const ALICE_DM = makeChannel({
  id: "dm-alice",
  name: "dm-alice",
  type: "dm",
  peerType: "user",
  peerId: "user-alice",
  peerName: "alice",
  peerDisplayName: "Alice",
});
const NOVA_LOUNGE = makeChannel({ id: "lounge-nova", name: "nova-lounge", loungeAgentId: "agent-nova", joined: true });
const NOVA_DM = makeChannel({
  id: "dm-nova",
  name: "dm-nova",
  type: "dm",
  peerType: "agent",
  peerId: "agent-nova",
  peerName: "nova",
  peerDisplayName: "Nova",
  lounge: { channelId: "lounge-nova", joined: true, unreadCount: 0, mentionCount: 0 },
} as Partial<Channel>);
const BOLT_DM = makeChannel({
  id: "dm-bolt",
  name: "dm-bolt",
  type: "dm",
  peerType: "agent",
  peerId: "agent-bolt",
  peerName: "bolt",
  peerDisplayName: "Bolt",
});

function installBridge(platform: "darwin" | "linux" | "win32" = "darwin") {
  const raise = vi.fn(async (_target: string) => true);
  const setReusable = vi.fn((_name: string | null) => undefined);
  const setTitleBarOverlay = vi.fn();
  const setPinchZoom = vi.fn();
  (window as unknown as BridgeHost).raftDesktop = {
    platform,
    titleBar: "overlay",
    facts: { canOpenNewWindow: false, objectWindows: true },
    objectWindows: {
      raise,
      setReusable,
      setTitleBarOverlay,
      setPinchZoom,
    },
  };
  return { raise };
}

function stubWindowOpen() {
  return vi.spyOn(window, "open").mockImplementation(() => {
    const child = new JSDOM("<!doctype html><html><body></body></html>", {
      pretendToBeVisual: true,
    }).window as unknown as ChildWindow;
    child.matchMedia = ((query: string) => ({
      matches: query.includes("min-width: 1024px") || query.includes("min-width: 768px"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    child.HTMLElement.prototype.scrollIntoView = () => {};
    child.HTMLElement.prototype.scrollTo = () => {};
    createdWindows.push(child);
    return child;
  });
}

function installDeskMatchMedia() {
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width: 1024px") || query.includes("min-width: 768px"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function Where() {
  const loc = useLocation();
  return <span data-testid="where">{`${loc.pathname}${loc.search}`}</span>;
}

function setupStores({
  flag = true,
  channels = [GENERAL_CH],
  dms = [ALICE_DM, NOVA_DM, BOLT_DM],
  lounges = [NOVA_LOUNGE],
}: {
  flag?: boolean;
  channels?: Channel[];
  dms?: Channel[];
  lounges?: Channel[];
} = {}) {
  Object.assign(api, {
    get: async (url: string) => {
      if (url.startsWith("/announcements/")) return { data: { announcements: [] }, headers: {} };
      if (url.startsWith("/messages/channel/thread-1")) {
        return {
          data: {
            messages: [
              makeMessage({ id: "reply-1", channelId: "thread-1", seq: 1, content: "thread reply inside window" }),
            ],
            historyLimited: false,
          },
          headers: {},
        };
      }
      if (url.startsWith("/messages/channel/")) {
        const ch = url.split("/messages/channel/")[1]?.split("?")[0] ?? "ch-1";
        return {
          data: {
            messages: [makeMessage({ id: "msg-1", channelId: ch, seq: 1 })],
            historyLimited: false,
          },
          headers: {},
        };
      }
      if (url.includes("/tasks")) return { data: { tasks: [] }, headers: {} };
      if (url.includes("/members")) return { data: { agents: [], humans: [], externalMembers: [] }, headers: {} };
      return { data: {}, headers: {} };
    },
    post: async () => ({ data: {}, headers: {} }),
    put: async () => ({ data: {}, headers: {} }),
    patch: async () => ({ data: {}, headers: {} }),
    delete: async () => ({ data: {}, headers: {} }),
  });
  triggerServerReset();
  resetServerFeatureFlagsForTests();
  useAuthStore.setState({
    user: { id: "user-me", name: "me", displayName: "Me" } as User,
    accessToken: "token",
    refreshToken: "refresh",
    initialized: true,
    loading: false,
  });
  useServerStore.setState({
    current: {
      id: "server-1",
      name: "Server 1",
      slug: "server",
      ownerId: "user-me",
      role: "member",
      plan: "free",
      hideHumansFromMembers: false,
      createdAt: "2026-11-22T00:00:00.000Z",
    },
    servers: [],
    members: [ALICE_MEMBER as never],
    sidebarOrder: { ...DEFAULT_SIDEBAR_ORDER },
  } as never);
  registerObjectWindowServerLayout("server-1");
  setServerFeatureFlagForTests("server-1", CHAT_OBJECT_WINDOW_FLAG_KEY, flag);
  setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  useAgentStore.setState({ agents: [NOVA_AGENT, BOLT_AGENT] });
  useChannelStore.setState({
    channels,
    dmChannels: dms,
    loungeChannels: lounges,
    channelActivity: {},
    loading: false,
    dmsLoading: false,
    ensureChannel: async (id: string) =>
      [...channels, ...dms, ...lounges].find((c) => c.id === id) ?? null,
    openDM: async (agentId: string) => {
      const existing = dms.find((d) => d.peerType === "agent" && d.peerId === agentId);
      if (existing) return existing;
      const created = makeChannel({
        id: `dm-${agentId}`,
        name: `dm-${agentId}`,
        type: "dm",
        peerType: "agent",
        peerId: agentId,
      });
      useChannelStore.setState((prev) => ({ dmChannels: [...prev.dmChannels, created] }));
      return created;
    },
    openLounge: async () => ({ channel: NOVA_LOUNGE, joined: true, canPost: true }),
  } as never);
  useMessageStore.setState({
    currentUserId: "user-me",
    currentChannelId: "ch-1",
    isNearBottom: true,
    unreadCounts: {},
    channelMessages: {
      "ch-1": [makeMessage({ id: "msg-1", channelId: "ch-1", seq: 1 })],
    },
  });
  useThreadStore.setState({
    openParentChannelId: null,
    openParentMessageId: null,
    openThreadChannelId: null,
    summaries: {
      "msg-1": {
        threadChannelId: "thread-1",
        replyCount: 1,
        lastReplyAt: "2026-11-22T12:01:00.000Z",
        participantIds: ["user-alice"],
        unreadCount: 0,
        firstUnreadMessageId: null,
      },
    },
  } as never);
}

afterEach(() => {
  cleanup();
  setToastManager(null);
  resetObjectWindowsForTests();
  Object.assign(api, originalApi);
  resetServerFeatureFlagsForTests();
  useChannelStore.setState({
    channels: [],
    dmChannels: [],
    loungeChannels: [],
    openDM: originalOpenDM,
    openLounge: originalOpenLounge,
    ensureChannel: originalEnsureChannel,
  } as never);
  useAgentStore.setState({ agents: [] });
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useServerStore.setState({ current: null, members: [], sidebarOrder: DEFAULT_SIDEBAR_ORDER } as never);
  useChannelSideCardStore.setState(useChannelSideCardStore.getInitialState(), true);
  setChannelSwitchInterceptor(null);
  localStorage.clear();
  delete (window as unknown as BridgeHost).raftDesktop;
  window.matchMedia = originalMatchMedia;
  vi.restoreAllMocks();
  for (const child of createdWindows.splice(0)) child.close();
});

const ev = (over: Partial<Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">> = {}) => ({
  button: 0,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  ...over,
});

test("isChatNewWindowClick respects platform modifier and excludes Alt / Shift / wrong-platform keys", () => {
  assert.equal(isChatNewWindowClick(ev({ metaKey: true }), true), true);
  assert.equal(isChatNewWindowClick(ev({ ctrlKey: true }), true), false, "macOS must not treat Ctrl+click as new window");
  assert.equal(isChatNewWindowClick(ev({ metaKey: true, altKey: true }), true), false, "⌘ Opt+click reserved for split view");
  assert.equal(isChatNewWindowClick(ev({ metaKey: true, shiftKey: true }), true), false, "Shift+click reserved for #376");
  assert.equal(isChatNewWindowClick(ev({ metaKey: true, ctrlKey: true }), true), false);
  assert.equal(isChatNewWindowClick(ev({ metaKey: true, button: 1 }), true), false);

  assert.equal(isChatNewWindowClick(ev({ ctrlKey: true }), false), true);
  assert.equal(isChatNewWindowClick(ev({ metaKey: true }), false), false);
  assert.equal(isChatNewWindowClick(ev({ ctrlKey: true, altKey: true }), false), false);
  assert.equal(isChatNewWindowClick(ev({ ctrlKey: true, shiftKey: true }), false), false);
});

test("formatChatWindowTitle formats conversation · server with fallback", () => {
  assert.equal(formatChatWindowTitle("#proj-workspace", "Raft"), "#proj-workspace · Raft");
  assert.equal(formatChatWindowTitle("@Alice", "Raft"), "@Alice · Raft");
  assert.equal(formatChatWindowTitle("Nova's Lounge", "Raft"), "Nova's Lounge · Raft");
  assert.equal(formatChatWindowTitle("#proj-workspace", null), "#proj-workspace");
  assert.equal(formatChatWindowTitle("#proj-workspace", "  "), "#proj-workspace");
});

test("flag off / non-Desktop: Sidebar Cmd+click navigates normally and context menu omits Open in new window", async () => {
  installDeskMatchMedia();
  const openSpy = stubWindowOpen();
  installBridge("darwin");
  setupStores({ flag: false });

  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server"]}>
        <Sidebar />
        <Where />
        <ObjectWindowsHost />
        <ChatObjectWindows />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });

  const channelRow = document.querySelector<HTMLElement>('[data-sidebar-channel-id="ch-1"]')!;
  await act(async () => {
    fireEvent.contextMenu(channelRow);
  });
  await waitFor(() => assert.ok(screen.getAllByRole("menuitem").length > 0));
  const offMenu = screen.getByRole("menu");
  assert.ok(offMenu.className.includes("min-w-60"), "flag off keeps the 240px sidebar menu minimum");
  assert.ok(offMenu.className.includes("max-w-(--available-width)"), "flag off grows to fit, capped by the window");
  assert.equal(offMenu.className.includes("min-w-72"), false);
  assert.ok(screen.queryByTestId("sidebar-ctx-open-in-new-window") === null, "flag off must omit menu item");

  await act(async () => {
    fireEvent.click(channelRow, { metaKey: true });
  });
  await waitFor(() => assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/ch-1"));
  assert.equal(openSpy.mock.calls.length, 0);
  assert.equal(useObjectWindowStore.getState().windows.size, 0);
});

test("flag on + Desktop: Sidebar Cmd/Ctrl-click and context menu open Chat object windows without navigating main window", async () => {
  installDeskMatchMedia();
  const { raise } = installBridge("darwin");
  const openSpy = stubWindowOpen();
  setupStores({ flag: true });

  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server"]}>
        <Sidebar />
        <Where />
        <ObjectWindowsHost />
        <ChatObjectWindows />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });

  const channelRow = document.querySelector<HTMLElement>('[data-sidebar-channel-id="ch-1"]')!;
  const dmRow = document.querySelector<HTMLElement>('[data-sidebar-channel-id="dm-alice"]')!;
  const agentRow = document.querySelector<HTMLElement>('[data-sidebar-channel-id="dm-bolt"]')!;
  const loungeRow = document.querySelector<HTMLElement>('[data-sidebar-channel-id="dm-nova"]')!;

  // Excluded modifier chords do not open object windows.
  await act(async () => {
    fireEvent.click(channelRow, { metaKey: true, altKey: true });
    fireEvent.click(channelRow, { metaKey: true, shiftKey: true });
    fireEvent.click(channelRow, { ctrlKey: true });
  });
  assert.equal(openSpy.mock.calls.length, 0);
  assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/ch-1");

  // Reset location conceptually by asserting non-navigation after Cmd+click on DM & Agent & Lounge:
  await act(async () => {
    fireEvent.click(dmRow, { metaKey: true });
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 1);
  assert.equal([...useObjectWindowStore.getState().windows.values()][0]?.key, "dm-alice");
  assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/ch-1", "Cmd+click keeps main window route untouched");

  // Re-opening raises existing window without opening a duplicate.
  await act(async () => {
    fireEvent.click(dmRow, { metaKey: true });
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 1);
  assert.equal(raise.mock.calls.length, 1);

  await act(async () => {
    fireEvent.click(agentRow, { metaKey: true });
    fireEvent.click(loungeRow, { metaKey: true });
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 3);
  const keys = [...useObjectWindowStore.getState().windows.values()].map((entry) => entry.key).sort();
  assert.deepEqual(keys, ["dm-alice", "dm-bolt", "lounge-nova"]);

  // Right-click on Nova's merged row opens the same Lounge window as Cmd+click.
  await act(async () => {
    fireEvent.contextMenu(loungeRow);
  });
  const loungeMenuItem = await screen.findByTestId("sidebar-ctx-open-in-new-window");
  await act(async () => {
    fireEvent.click(loungeMenuItem);
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 3, "raises existing Nova Lounge window");
  assert.equal(raise.mock.calls.length, 2);

  // Right-click context menu on Channel shows "Open in new window" with ⌘ Click hint after read/notify items, and opens window with opener focus return.
  await act(async () => {
    fireEvent.contextMenu(channelRow);
  });
  const menuItem = await screen.findByTestId("sidebar-ctx-open-in-new-window");
  const flagOnMenu = screen.getByRole("menu");
  assert.ok(flagOnMenu.className.includes("min-w-72"), "flag on widens sidebar menu to min-w-72 for shortcut hint");
  assert.equal(flagOnMenu.className.includes("w-60"), false);
  assert.equal(flagOnMenu.className.includes("min-w-60"), false);
  const allMenuItems = screen.getAllByRole("menuitem");
  const openIdx = allMenuItems.indexOf(menuItem);
  const readIdx = allMenuItems.findIndex((item) => /mark .*read/i.test(item.textContent ?? ""));
  const pinIdx = allMenuItems.findIndex((item) => /^(pin|unpin)\b/i.test(item.textContent ?? ""));
  assert.equal(openIdx > 0, true, "Open in new window must not sit at top of menu");
  assert.equal(readIdx >= 0 && openIdx > readIdx, true, "Open in new window follows Mark as read/unread");
  assert.equal(pinIdx > openIdx, true, "Open in new window precedes Pin / Move to section");
  assert.equal(menuItem.previousElementSibling?.getAttribute("role"), "separator");
  // Copy channel name shares the group, after Open in new window; the group then ends.
  const copyName = menuItem.nextElementSibling;
  assert.equal(copyName?.getAttribute("data-testid"), "sidebar-ctx-copy-channel-name");
  assert.equal(copyName?.nextElementSibling?.getAttribute("role"), "separator");
  assert.ok(menuItem.querySelector("svg") !== null);
  assert.ok(menuItem.textContent?.includes("Open in new window"));
  assert.ok(menuItem.textContent?.includes("⌘ Click"));
  assert.equal(menuItem.textContent?.includes("⌘+Click"), false);
  assert.equal(chatNewWindowShortcutMessageId(true), "objectWindow.openInNewWindow.shortcutMac");
  assert.equal(chatNewWindowShortcutMessageId(false), "objectWindow.openInNewWindow.shortcutOther");

  await act(async () => {
    fireEvent.click(menuItem);
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 4);
  assert.ok(screen.queryByTestId("sidebar-ctx-open-in-new-window") === null, "menu closes on selection");
  const channelEntry = [...useObjectWindowStore.getState().windows.values()].find((entry) => entry.key === "ch-1")!;
  assert.equal(channelEntry.openedFrom?.deref() === channelRow, true, "context menu records sidebar row as opener");

  // Closing a Chat object window opened via the context menu restores focus to the sidebar row.
  (document.activeElement as HTMLElement | null)?.blur?.();
  await act(async () => {
    closeObjectWindow(channelEntry.name);
  });
  assert.equal(document.activeElement === channelRow, true, "closing context-opened window returns focus to row");
});

test("ChatWindowView renders direction-A frame bar, non-duplicated header, OS title, local right thread pane, and Open in main window", async () => {
  installDeskMatchMedia();
  const { raise } = installBridge("linux");
  stubWindowOpen();
  setupStores({ flag: true });

  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server/channel/ch-1"]}>
        <Where />
        <div data-testid="channel-side-slot" />
        <ObjectWindowsHost />
        <ChatObjectWindows />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });

  await act(async () => {
    assert.equal(openChatInWindow("ch-1"), true);
  });

  const channelWin = [...useObjectWindowStore.getState().windows.values()][0]!;
  const childDom = within(channelWin.doc.body);

  await waitFor(() => {
    assert.ok(childDom.queryByTestId("chat-window-frame-bar") !== null);
  });
  const frameBar = childDom.getByTestId("chat-window-frame-bar");
  assert.ok(frameBar.textContent?.includes("#general"));
  assert.ok(frameBar.className.split(/\s+/).includes("h-[36px]"));
  assert.ok(frameBar.className.split(/\s+/).includes("border-b"));
  assert.ok(frameBar.querySelector('[data-slot="icon-tile"][data-size="sm"]') !== null);
  assert.ok(frameBar.querySelector("button, a, input, [tabindex]") === null);
  assert.equal(channelWin.doc.title, "#general · Server 1");

  // Header suppresses duplicate channel title/icon button, mobile back button, and replaces Expand with Open in main window.
  assert.ok(childDom.queryByTestId("channel-header-title-button") === null);
  assert.ok(childDom.queryByTestId("chat-mobile-back") === null);
  assert.ok(childDom.queryByTestId("row-expand-conversation") === null);
  assert.ok(childDom.queryByTestId("channel-header-description")?.textContent?.includes("Team updates"));
  assert.ok(childDom.queryByTestId("chat-window-open-in-main") !== null);

  // Side card portals stay detached from main window.
  assert.equal(screen.getByTestId("channel-side-slot").childElementCount, 0);

  // Open thread locally inside Chat object window via reply badge.
  await act(async () => {
    fireEvent.click(await childDom.findByTestId("message-thread-replies-badge"));
  });
  await waitFor(() => {
    assert.ok(childDom.queryByTestId("chat-window-thread-pane") !== null);
    assert.ok(childDom.queryByTestId("thread-close") !== null);
  });
  assert.equal(useThreadStore.getState().openParentMessageId, null, "local thread must not mutate main window threadStore");
  assert.ok(childDom.queryByTestId("row-expand-thread") === null, "object window thread omits main Expand control");

  // Escape on focused thread control closes ONLY the local thread pane without closing the Chat object window.
  const threadClose = childDom.getByTestId("thread-close");
  threadClose.focus();
  await act(async () => {
    fireEvent.keyDown(threadClose, { key: "Escape" });
    await Promise.resolve();
  });
  await waitFor(() => assert.ok(childDom.queryByTestId("chat-window-thread-pane") === null));
  assert.equal(useObjectWindowStore.getState().windows.has(channelWin.name), true, "Escape must not close Chat object window");

  // With no thread pane open, Escape inside the main pane leaves the Chat object window open.
  const openInMain = childDom.getByTestId("chat-window-open-in-main");
  openInMain.focus();
  await act(async () => {
    fireEvent.keyDown(openInMain, { key: "Escape" });
    await Promise.resolve();
  });
  assert.equal(useObjectWindowStore.getState().windows.has(channelWin.name), true);

  // Thread × also closes only the local thread pane.
  await act(async () => {
    fireEvent.click(await childDom.findByTestId("message-thread-replies-badge"));
  });
  await waitFor(() => assert.ok(childDom.queryByTestId("chat-window-thread-pane") !== null));
  await act(async () => {
    fireEvent.click(childDom.getByTestId("thread-close"));
  });
  await waitFor(() => assert.ok(childDom.queryByTestId("chat-window-thread-pane") === null));
  assert.equal(useObjectWindowStore.getState().windows.has(channelWin.name), true);

  // Re-open local thread, then click Open in main window: preserves ?thread= on navigation and closes window.
  await act(async () => {
    fireEvent.click(await childDom.findByTestId("message-thread-replies-badge"));
  });
  await waitFor(() => assert.ok(childDom.queryByTestId("chat-window-thread-pane") !== null));
  await act(async () => {
    fireEvent.click(childDom.getByTestId("chat-window-open-in-main"));
  });
  assert.deepEqual(raise.mock.calls, [["main"]]);
  await waitFor(() => {
    assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/ch-1?thread=ch-1%3Amsg-1");
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 0);

  // DM and Lounge windows use avatars without IconTile sm box; an agent's Lounge window keeps the avatar's Lounge / Private chat menu.
  await act(async () => {
    assert.equal(openChatInWindow("dm-alice"), true);
    assert.equal(openChatInWindow("lounge-nova"), true);
  });
  const dmWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "dm-alice")!;
  const loungeWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "lounge-nova")!;
  await waitFor(() => {
    assert.equal(dmWin.doc.title, "@Alice · Server 1");
    assert.equal(loungeWin.doc.title, "Nova's Lounge · Server 1");
  });
  assert.ok(dmWin.doc.body.querySelector('[data-testid="chat-window-frame-bar"] [data-slot="icon-tile"]') === null);
  assert.ok(loungeWin.doc.body.querySelector('[data-testid="chat-window-frame-bar"] [data-slot="icon-tile"]') === null);
  assert.ok(within(loungeWin.doc.body).queryByTestId("agent-conversation-menu-trigger") !== null);
  assert.ok(within(loungeWin.doc.body).queryByTestId("agent-conversation-switch") === null);
});

test("ChatWindowView isolates details drawer, switch interceptor, thread permalinks, focus consumption, Lounge/Private chat menu, and Ctrl+Click hint", async () => {
  const CH_HEX_1 = "11111111-1111-4111-8111-111111111111";
  const PARENT_1 = "22222222-2222-4222-8222-222222222222";
  const REPLY_1 = "33333333-3333-4333-8333-333333333333";
  const THREAD_1 = "77777777-7777-4777-8777-777777777777";
  const CH_HEX_2 = "44444444-4444-4444-8444-444444444444";
  const PARENT_2 = "55555555-5555-4555-8555-555555555555";
  const REPLY_2 = "66666666-6666-4666-8666-666666666666";
  const THREAD_2 = "88888888-8888-4888-8888-888888888888";

  const hexCh1 = makeChannel({ id: CH_HEX_1, name: "design", description: "Design channel" });
  const hexCh2 = makeChannel({ id: CH_HEX_2, name: "ops", description: "Ops channel" });
  const sameUrl = `https://app.slock.ai/s/server/channel/${CH_HEX_1}?msg=${REPLY_1}&thread=${CH_HEX_1}%3A${PARENT_1}`;
  const crossUrl = `https://app.slock.ai/s/server/channel/${CH_HEX_2}?msg=${REPLY_2}&thread=${CH_HEX_2}%3A${PARENT_2}`;

  installDeskMatchMedia();
  const { raise } = installBridge("win32");
  stubWindowOpen();
  setupStores({ flag: true, channels: [GENERAL_CH, hexCh1, hexCh2] });

  const baseGet = api.get;
  Object.assign(api, {
    get: async (url: string, config?: unknown) => {
      if (url.startsWith(`/messages/channel/${CH_HEX_1}`)) {
        return {
          data: {
            messages: useMessageStore.getState().channelMessages[CH_HEX_1] ?? [],
            historyLimited: false,
          },
          headers: {},
        };
      }
      if (url.startsWith(`/messages/channel/${CH_HEX_2}`)) {
        return {
          data: {
            messages: useMessageStore.getState().channelMessages[CH_HEX_2] ?? [],
            historyLimited: false,
          },
          headers: {},
        };
      }
      if (url === `/messages/context/${REPLY_1}`) {
        return {
          data: {
            messages: [makeMessage({ id: REPLY_1, channelId: THREAD_1, seq: 1, content: "focused reply" })],
            hasOlder: false,
            hasNewer: true,
            historyLimited: false,
          },
          headers: {},
        };
      }
      if (url.startsWith(`/messages/channel/${THREAD_1}`)) {
        return {
          data: {
            messages: [
              makeMessage({ id: REPLY_1, channelId: THREAD_1, seq: 1, content: "focused reply" }),
              makeMessage({ id: "99999999-9999-4999-8999-999999999999", channelId: THREAD_1, seq: 2, content: "latest reply" }),
            ],
            historyLimited: false,
          },
          headers: {},
        };
      }
      return (baseGet as (u: string, c?: unknown) => Promise<unknown>)(url, config);
    },
  });

  useMessageStore.setState((prev) => ({
    ...prev,
    channelMessages: {
      ...prev.channelMessages,
      [CH_HEX_1]: [
        makeMessage({
          id: PARENT_1,
          channelId: CH_HEX_1,
          seq: 1,
          content: `Check [same thread](${sameUrl}) and [other channel](${crossUrl})`,
        }),
      ],
      [CH_HEX_2]: [makeMessage({ id: PARENT_2, channelId: CH_HEX_2, seq: 1, content: "ops root" })],
    },
  }));
  useThreadStore.setState((prev) => ({
    ...prev,
    summaries: {
      ...prev.summaries,
      [PARENT_1]: { threadChannelId: THREAD_1, replyCount: 2, lastReplyAt: "2026-11-22T12:01:00.000Z", participantIds: ["user-alice"], unreadCount: 0, firstUnreadMessageId: null },
      [PARENT_2]: { threadChannelId: THREAD_2, replyCount: 1, lastReplyAt: "2026-11-22T12:01:00.000Z", participantIds: ["user-alice"], unreadCount: 0, firstUnreadMessageId: null },
    },
  }));

  const sentinelInterceptor = vi.fn(() => false);
  setChannelSwitchInterceptor(sentinelInterceptor);

  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server/channel/ch-1"]}>
        <Sidebar />
        <Where />
        <div className="contents" data-testid="channel-side-slot"><ChannelSideArea /></div>
        <ObjectWindowsHost />
        <ChatObjectWindows />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });

  assert.equal(useSideSections.getState().mounted, true);

  // Windows/Linux context menu uses Ctrl+Click hint.
  const winRow = document.querySelector<HTMLElement>(`[data-sidebar-channel-id="${CH_HEX_1}"]`)!;
  await act(async () => {
    fireEvent.contextMenu(winRow);
  });
  const ctxItem = await screen.findByTestId("sidebar-ctx-open-in-new-window");
  assert.ok(ctxItem.textContent?.includes("Ctrl+Click"));
  await act(async () => {
    fireEvent.click(ctxItem);
  });

  const channelWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === CH_HEX_1)!;
  const childDom = within(channelWin.doc.body);
  await waitFor(() => assert.ok(childDom.queryByTestId("chat-window-frame-bar") !== null));

  // ChatWindowView's ChannelOverflowMenu must not overwrite main window's switch interceptor.
  requestChannelNavigation("/s/server/channel/ch-other", () => {});
  assert.equal(sentinelInterceptor.mock.calls.length, 1);

  // Opening channel settings inside ChatWindowView stays in channelWin below the 36px frame bar.
  await act(async () => {
    fireEvent.click(await childDom.findByTestId("channel-overflow-trigger"));
  });
  const detailsStandalone = await childDom.findByTestId("channel-details-standalone");
  assert.ok(detailsStandalone.className.split(/\s+/).includes("top-[36px]"));
  assert.ok(document.body.querySelector('[data-testid="channel-details-standalone"]') === null);
  assert.ok(screen.getByTestId("channel-side-slot").querySelector('[data-testid="channel-details"]') === null);
  assert.notEqual(useChannelSideCardStore.getState().focusedCard, "details");

  await act(async () => {
    fireEvent.click(childDom.getByTestId("channel-details-close"));
  });
  await waitFor(() => assert.ok(childDom.queryByTestId("channel-details-standalone") === null));

  // Same-channel thread permalink opens locally inside ChatWindowView without raising or navigating main.
  const sameChip = await waitFor(() => {
    const el = channelWin.doc.body.querySelector<HTMLAnchorElement>(`a[data-select-screenshot-author-link="${sameUrl}"]`);
    assert.ok(el !== null);
    return el;
  });
  await act(async () => {
    fireEvent.click(sameChip);
  });
  await waitFor(() => {
    assert.ok(childDom.queryByTestId("chat-window-thread-pane") !== null);
    assert.ok(childDom.queryByText("focused reply") !== null);
  });
  assert.equal(raise.mock.calls.length, 0);
  assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/ch-1");
  assert.equal(useThreadStore.getState().openParentMessageId, null);

  // Cross-channel thread permalink navigates main with ?thread= & ?msg= without replacing local thread pane.
  const crossChip = channelWin.doc.body.querySelector<HTMLAnchorElement>(`a[data-select-screenshot-author-link="${crossUrl}"]`);
  assert.ok(crossChip !== null);
  await act(async () => {
    fireEvent.click(crossChip);
  });
  await waitFor(() => {
    const navigated = new URL(screen.getByTestId("where").textContent!, "https://app.slock.ai");
    assert.equal(navigated.pathname, `/s/server/channel/${CH_HEX_2}`);
    assert.equal(navigated.searchParams.get("thread"), `${CH_HEX_2}:${PARENT_2}`);
    assert.equal(navigated.searchParams.get("msg"), REPLY_2);
  });
  assert.equal(useThreadStore.getState().openParentMessageId, null);
  assert.ok(childDom.queryByTestId("chat-window-thread-pane") !== null);
  assert.ok(childDom.queryByText("focused reply") !== null);

  // Consume local thread focus via Jump-to-latest/Back-to-bottom: Open in main must NOT carry stale &msg=.
  const bottomJumpBtn = await waitFor(() => {
    const btn = childDom.getByTestId("thread-bottom-controls").querySelector("button");
    assert.ok(btn !== null);
    return btn;
  });
  await act(async () => {
    fireEvent.click(bottomJumpBtn);
  });
  await waitFor(() => assert.ok(childDom.queryByText("latest reply") !== null));

  await act(async () => {
    fireEvent.click(childDom.getByTestId("chat-window-open-in-main"));
  });
  assert.ok(raise.mock.calls.some((args) => args[0] === "main"));
  await waitFor(() => {
    assert.equal(
      screen.getByTestId("where").textContent,
      `/s/server/channel/${CH_HEX_1}?thread=${CH_HEX_1}%3A${PARENT_1}`,
    );
  });

  // Switching Lounge <-> Private inside an Agent Lounge window switches IN PLACE inside the same OS window.
  await act(async () => {
    assert.equal(openChatInWindow("lounge-nova"), true);
  });
  const loungeWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "lounge-nova")!;
  const originalWinName = loungeWin.name;
  // The avatar's menu, in the window's own document: press the avatar, then the side.
  const chooseSide = async (side: "lounge" | "private") => {
    const dom = within(loungeWin.doc.body);
    await waitFor(() => assert.ok(dom.queryByTestId("agent-conversation-menu-trigger")?.getAttribute("data-side") === (side === "lounge" ? "private" : "lounge")));
    fireEvent.click(dom.getByTestId("agent-conversation-menu-trigger"));
    const item = await dom.findByTestId(`agent-conversation-menu-${side}`);
    await act(async () => {
      fireEvent.click(item);
    });
  };
  await chooseSide("private");
  await waitFor(() => {
    const switched = useObjectWindowStore.getState().windows.get(originalWinName);
    assert.equal(switched?.key, "dm-nova");
    assert.equal(switched?.doc.title, "@Nova · Server 1");
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 1, "must stay one window when switching in place");

  // Switching back Private -> Lounge also stays in the same OS window.
  await chooseSide("lounge");
  await waitFor(() => {
    const switchedBack = useObjectWindowStore.getState().windows.get(originalWinName);
    assert.equal(switchedBack?.key, "lounge-nova");
    assert.equal(switchedBack?.doc.title, "Nova's Lounge · Server 1");
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 1);

  // If the other side already has its own open window, switching raises it and closes the duplicate.
  await act(async () => {
    assert.equal(openChatInWindow("dm-nova"), true);
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 2);
  const existingDmWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "dm-nova")!;
  raise.mockClear();
  await chooseSide("private");
  await waitFor(() => {
    assert.equal(useObjectWindowStore.getState().windows.size, 1);
    assert.equal(useObjectWindowStore.getState().windows.has(existingDmWin.name), true);
  });
  assert.deepEqual(raise.mock.calls, [[existingDmWin.name]]);
});

test("kbd.md shortcut labels across all 8 locales use no + on Mac and localize Click", () => {
  assert.equal(en["objectWindow.openInNewWindow.shortcutMac"], "⌘ Click");
  assert.equal(en["objectWindow.openInNewWindow.shortcutOther"], "Ctrl+Click");
  assert.equal(zhCn["objectWindow.openInNewWindow.shortcutMac"], "⌘ 点击");
  assert.equal(zhCn["objectWindow.openInNewWindow.shortcutOther"], "Ctrl+点击");

  for (const [locale, catalog] of [
    ["zh-cn", zhCn],
    ["zh-tw", zhTw],
    ["ja", ja],
    ["ko", ko],
    ["es", es],
    ["pt-br", ptBr],
    ["ru", ru],
  ] as const) {
    const mac = catalog["objectWindow.openInNewWindow.shortcutMac"] ?? "";
    const other = catalog["objectWindow.openInNewWindow.shortcutOther"] ?? "";
    assert.equal(mac.startsWith("⌘ "), true, `${locale} Mac shortcut omits +: ${mac}`);
    assert.equal(mac.includes("+"), false, `${locale} Mac shortcut must not contain +: ${mac}`);
    assert.equal(other.startsWith("Ctrl+"), true, `${locale} Other shortcut uses Ctrl+: ${other}`);
    assert.equal(mac.includes("Click"), false, `${locale} Mac shortcut must translate Click: ${mac}`);
    assert.equal(other.includes("Click"), false, `${locale} Other shortcut must translate Click: ${other}`);
  }
});

test("exceeding MAX_OBJECT_WINDOWS shows a toast and leaves the main window untouched", async () => {
  installDeskMatchMedia();
  const { raise } = installBridge("darwin");
  stubWindowOpen();
  const extraChannels = Array.from({ length: MAX_OBJECT_WINDOWS + 1 }, (_, index) =>
    makeChannel({ id: `ch-limit-${index + 1}`, name: `room-${index + 1}` }),
  );
  setupStores({ flag: true, channels: extraChannels });

  const toasts: Array<{ title: string; type?: string }> = [];
  setToastManager({ add: (t) => { toasts.push({ title: t.title, type: t.type }); } });

  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server/channel/ch-limit-1"]}>
        <Sidebar />
        <Where />
        <ObjectWindowsHost />
        <ChatObjectWindows />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });

  // Open MAX_OBJECT_WINDOWS windows via Cmd+click.
  for (let i = 1; i <= MAX_OBJECT_WINDOWS; i++) {
    const row = document.querySelector<HTMLElement>(`[data-sidebar-channel-id="ch-limit-${i}"]`)!;
    await act(async () => {
      fireEvent.click(row, { metaKey: true });
    });
  }
  assert.equal(useObjectWindowStore.getState().windows.size, MAX_OBJECT_WINDOWS);
  assert.equal(toasts.length, 0);

  // Opening a 9th channel via Cmd+click shows the limit toast without navigating main window.
  const ninthRow = document.querySelector<HTMLElement>(`[data-sidebar-channel-id="ch-limit-${MAX_OBJECT_WINDOWS + 1}"]`)!;
  await act(async () => {
    fireEvent.click(ninthRow, { metaKey: true });
  });
  assert.equal(useObjectWindowStore.getState().windows.size, MAX_OBJECT_WINDOWS);
  assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/ch-limit-1", "main window stays on current conversation");
  assert.deepEqual(toasts, [{ title: "You can open up to 8 windows at once", type: "info" }]);

  // Opening a 9th channel via context menu shows the same toast without navigating main window.
  await act(async () => {
    fireEvent.contextMenu(ninthRow);
  });
  const ninthMenuItem = await screen.findByTestId("sidebar-ctx-open-in-new-window");
  await act(async () => {
    fireEvent.click(ninthMenuItem);
  });
  assert.equal(useObjectWindowStore.getState().windows.size, MAX_OBJECT_WINDOWS);
  assert.equal(screen.getByTestId("where").textContent, "/s/server/channel/ch-limit-1");
  assert.equal(toasts.length, 2);

  // Re-opening one of the 8 already-open rows still raises it with no limit toast.
  raise.mockClear();
  const firstRow = document.querySelector<HTMLElement>('[data-sidebar-channel-id="ch-limit-1"]')!;
  await act(async () => {
    fireEvent.click(firstRow, { metaKey: true });
  });
  assert.equal(toasts.length, 2);
  assert.equal(raise.mock.calls.length, 1);
});

test("opening or switching to a hidden DM / Agent Lounge in a Chat window reopens it in sidebarOrder", async () => {
  installDeskMatchMedia();
  installBridge("linux");
  stubWindowOpen();
  setupStores({ flag: true });

  const patchCalls: Array<{ url: string; body: unknown }> = [];
  const basePatch = api.patch;
  Object.assign(api, {
    patch: async (url: string, body: unknown, config?: unknown) => {
      patchCalls.push({ url, body });
      if (url.endsWith("/sidebar-order") && typeof body === "object" && body !== null) {
        return { data: body, headers: {} };
      }
      return (basePatch as (u: string, b?: unknown, c?: unknown) => Promise<unknown>)(url, body, config);
    },
  });

  useServerStore.setState((prev) => ({
    ...prev,
    sidebarOrder: {
      ...prev.sidebarOrder,
      hiddenDmIds: ["dm-alice", "lounge-nova", "dm-keep-hidden"],
    },
  }));

  // Opening a non-hidden channel must not touch hiddenDmIds.
  await act(async () => {
    assert.equal(openChatInWindow("ch-1"), true);
  });
  assert.equal(patchCalls.length, 0);
  assert.deepEqual(useServerStore.getState().sidebarOrder.hiddenDmIds, ["dm-alice", "lounge-nova", "dm-keep-hidden"]);

  // Opening a hidden DM in a Chat object window removes it from hiddenDmIds and persists sidebarOrder.
  await act(async () => {
    assert.equal(openChatInWindow("dm-alice"), true);
  });
  assert.deepEqual(useServerStore.getState().sidebarOrder.hiddenDmIds, ["lounge-nova", "dm-keep-hidden"]);
  await waitFor(() => {
    assert.equal(patchCalls.length, 1);
  });
  assert.equal(patchCalls[0]?.url, "/servers/server-1/sidebar-order");
  assert.deepEqual(patchCalls[0]?.body, { hiddenDmIds: ["lounge-nova", "dm-keep-hidden"] });

  // Switching in place via replaceChatWindow also reopens a hidden DM / Agent Lounge.
  const dmWin = [...useObjectWindowStore.getState().windows.values()].find((entry) => entry.key === "dm-alice")!;
  await act(async () => {
    assert.equal(replaceChatWindow(dmWin.name, "lounge-nova"), true);
  });
  assert.deepEqual(useServerStore.getState().sidebarOrder.hiddenDmIds, ["dm-keep-hidden"]);
  await waitFor(() => {
    assert.equal(patchCalls.length, 2);
  });
  assert.equal(patchCalls[1]?.url, "/servers/server-1/sidebar-order");
  assert.deepEqual(patchCalls[1]?.body, { hiddenDmIds: ["dm-keep-hidden"] });

  // Capped at MAX_OBJECT_WINDOWS or flag-off opens must NOT reopen hidden DMs.
  await act(async () => {
    for (let i = 0; i < MAX_OBJECT_WINDOWS - 2; i += 1) {
      assert.equal(openChatInWindow(`fill-${i}`), true);
    }
    assert.equal(useObjectWindowStore.getState().windows.size, MAX_OBJECT_WINDOWS);
    assert.equal(openChatInWindow("dm-keep-hidden"), false);
  });
  assert.equal(patchCalls.length, 2);
  assert.deepEqual(useServerStore.getState().sidebarOrder.hiddenDmIds, ["dm-keep-hidden"]);

  await act(async () => {
    for (const entry of [...useObjectWindowStore.getState().windows.values()]) {
      closeObjectWindow(entry.name);
    }
    setServerFeatureFlagForTests("server-1", CHAT_OBJECT_WINDOW_FLAG_KEY, false);
    assert.equal(openChatInWindow("dm-keep-hidden"), false);
  });
  assert.equal(patchCalls.length, 2);
  assert.deepEqual(useServerStore.getState().sidebarOrder.hiddenDmIds, ["dm-keep-hidden"]);
});
