/**
 * Thread object windows (`kind: "thread"`, #proj-workspace:#377 PR 3):
 * - Entry points behind `chat_object_window_v0` + Desktop:
 *   - Side thread `⋯ › Open in new window` (main window & Chat window right pane) pops thread out and closes source side pane
 *   - Message reply badge (`ThreadRepliesBadge`) and inline replies (`InlineThreadReplies`) Cmd/Ctrl+Click (excluding Alt/Shift/wrong modifier)
 *   - Activity (`ThreadsInbox`) Cmd/Ctrl+Click & `InboxContextMenu` "Open in new window" (excluding task conversations & object rows), returning focus on close
 * - Flag-off & non-Desktop zero DOM/behavior change
 * - Direction-A 36px `ObjectWindowFrameBar` (`ThreadIcon` in `IconTile sm`, `"Thread in {place}"`, OS title)
 * - Non-duplicated `ThreadPanelHeader`, `Open in main window` (`?thread=` / `&msg=`), `View in channel` (`?msg=`), Escape not closing standalone thread window
 * - `MAX_OBJECT_WINDOWS` limit toast & keeping source side pane open
 * - Server switch / leaving MainLayout placeholder + auto-recovery + left-server safety + 8-locale i18n keys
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
const { AppObjectWindows } = await import("../src/components/layout/AppObjectWindows");
const { default: MessageItem } = await import("../src/components/message/MessageItem");
const { AuthenticatedThreadPanel } = await import("../src/features/thread/AuthenticatedThreadPanel");
const { ThreadsInbox } = await import("../src/features/thread/ThreadsInbox");
const { useAgentStore } = await import("../src/store/agentStore");
import type { Agent } from "../src/store/agentStore";
const { useAuthStore } = await import("../src/store/authStore");
import type { User } from "../src/store/authStore";
const { useChannelStore } = await import("../src/store/channelStore");
import type { Channel } from "../src/store/channelStore";
const { DEFAULT_SIDEBAR_ORDER } = await import("../src/store/events/serverEvents");
const { cancelInboxBackgroundRefresh, useInboxStore } = await import("../src/store/inboxStore");
import type { InboxItem } from "../src/store/inboxStore";
const { useMessageStore } = await import("../src/store/messageStore");
import type { Message } from "../src/store/messageStore";
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const {
  AGENT_LOUNGE_FLAG_KEY,
  CHAT_OBJECT_WINDOW_FLAG_KEY,
  resetServerFeatureFlagsForTests,
  setServerFeatureFlagForTests,
} = await import("../src/store/serverFeatureFlags");
const { useSearchContentStore } = await import("../src/store/searchContentStore");
const { useThreadStore } = await import("../src/store/threadStore");
const { setToastManager } = await import("../src/components/toastBridge");
const { TestIntlProvider } = await import("./helpers/intl");
const { en } = await import("../src/i18n/messages/en");
const { zhCn } = await import("../src/i18n/messages/zh-cn");
const { zhTw } = await import("../src/i18n/messages/zh-tw");
const { ja } = await import("../src/i18n/messages/ja");
const { ko } = await import("../src/i18n/messages/ko");
const { es } = await import("../src/i18n/messages/es");
const { ptBr } = await import("../src/i18n/messages/pt-br");
const { ru } = await import("../src/i18n/messages/ru");
const {
  MAX_OBJECT_WINDOWS,
  THREAD_OBJECT_WINDOW_KIND,
  closeObjectWindow,
  openChatInWindow,
  openThreadInWindow,
  threadWindowKey,
  useObjectWindowServerLayout,
} = await import("../src/features/objectWindows");
const { openObjectWindowInMain, resetObjectWindowsForTests, useObjectWindowStore } = await import("../src/features/objectWindows/objectWindowStore");

type ChildWindow = Window & typeof globalThis;
type BridgeHost = { raftDesktop?: unknown };

const originalApi = { get: api.get, post: api.post, put: api.put, patch: api.patch, delete: api.delete };
const originalOpenDM = useChannelStore.getState().openDM;
const originalOpenLounge = useChannelStore.getState().openLounge;
const originalEnsureChannel = useChannelStore.getState().ensureChannel;
const originalMatchMedia = window.matchMedia;
const createdWindows: ChildWindow[] = [];

const SERVER_1 = {
  id: "server-1",
  name: "Server 1",
  slug: "server-1",
  ownerId: "user-me",
  role: "member" as const,
  plan: "free" as const,
  hideHumansFromMembers: false,
  createdAt: "2026-11-22T00:00:00.000Z",
};

const SERVER_2 = {
  id: "server-2",
  name: "Server 2",
  slug: "server-2",
  ownerId: "user-me",
  role: "member" as const,
  plan: "free" as const,
  hideHumansFromMembers: false,
  createdAt: "2026-11-22T00:00:00.000Z",
};

const NOVA_AGENT = {
  id: "agent-nova",
  name: "nova",
  displayName: "Nova",
  status: "active",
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
    content: "parent starter message",
    senderType: "user",
    senderId: "user-alice",
    senderName: "Alice",
    messageType: "chat",
    createdAt: "2026-11-22T12:00:00.000Z",
    reactions: [],
    ...overrides,
  };
}

const GENERAL_CH = makeChannel({ id: "ch-1", name: "general", type: "channel" });
const DESIGN_CH = makeChannel({ id: "ch-2", name: "design", type: "channel" });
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

const THREAD_INBOX_ITEM: InboxItem = {
  kind: "thread",
  threadChannelId: "thread-1",
  parentMessageId: "msg-1",
  parentChannelId: "ch-1",
  parentChannelName: "general",
  parentChannelType: "channel",
  parentMessagePreview: "parent starter message",
  parentMessageSenderId: "user-alice",
  parentMessageSenderType: "user",
  latestActivityPreview: "unread reply",
  latestActivitySenderId: "user-bob",
  latestActivitySenderName: "Bob",
  latestActivitySenderType: "user",
  latestActivityMessageId: "reply-latest",
  latestActivitySeq: "2",
  firstUnreadMessageId: "reply-unread",
  firstMentionMessageId: null,
  unreadCount: 1,
  replyCount: 2,
  lastActivityAt: "2026-11-22T12:05:00.000Z",
  lastReplyAt: "2026-11-22T12:05:00.000Z",
  taskNumber: null,
  taskStatus: null,
  taskClaimedByName: null,
  isFollowing: true,
  hasMention: false,
};

const TASK_THREAD_INBOX_ITEM: InboxItem = {
  ...THREAD_INBOX_ITEM,
  kind: "thread",
  conversationKind: "task",
  threadChannelId: "thread-task",
  parentMessageId: "",
  taskId: "task-1",
  taskNumber: 7,
  taskStatus: "in_progress",
  taskTitle: "Task discussion",
  lastActivityAt: "2026-11-22T12:04:30.000Z",
};

const CHANNEL_INBOX_ITEM: InboxItem = {
  kind: "channel",
  channelId: "ch-2",
  channelName: "design",
  channelType: "channel",
  lastMessageId: "msg-ch2",
  latestActivitySeq: "10",
  firstUnreadMessageId: "msg-ch2",
  firstMentionMessageId: null,
  unreadCount: 1,
  hasMention: false,
  lastMessageAt: "2026-11-22T12:06:00.000Z",
  lastMessagePreview: "design note",
  lastMessageSenderId: "user-alice",
  lastMessageSenderName: "Alice",
  lastMessageSenderType: "user",
  latestDelegatedBy: null,
  latestRetracted: false,
};

const OBJECT_INBOX_ITEM = {
  kind: "object",
  objectKind: "artifact",
  objectId: "art-1",
  summary: null,
  home: { kind: "server" },
  latestEvent: {
    eventKind: "created",
    reason: "following",
    actor: { type: "user", id: "user-alice", name: "Alice" },
    at: "2026-11-22T12:04:00.000Z",
  },
  preview: null,
  target: null,
  unreadCount: 1,
  hasMention: false,
  isFollowing: true,
  lastActivityAt: "2026-11-22T12:04:00.000Z",
  doneFrontierSeq: "1",
} as unknown as InboxItem;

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

function installBridge(platform: "darwin" | "linux" | "win32" = "darwin", objectWindows = true) {
  const raise = vi.fn(async (_target: string) => true);
  (window as unknown as BridgeHost).raftDesktop = {
    platform,
    titleBar: "overlay",
    facts: { canOpenNewWindow: false, objectWindows },
    objectWindows: {
      raise,
      setReusable: vi.fn(),
      setTitleBarOverlay: vi.fn(),
      setPinchZoom: vi.fn(),
    },
  };
  return { raise };
}

function stubWindowOpen() {
  return vi.spyOn(window, "open").mockImplementation(() => {
    const child = new JSDOM("<!doctype html><html><body></body></html>", {
      pretendToBeVisual: true,
    }).window as unknown as ChildWindow;
    child.matchMedia = window.matchMedia;
    child.HTMLElement.prototype.scrollIntoView = () => {};
    child.HTMLElement.prototype.scrollTo = () => {};
    createdWindows.push(child);
    return child;
  });
}

function Where() {
  const loc = useLocation();
  return <span data-testid="where">{`${loc.pathname}${loc.search}`}</span>;
}

function ServerLayoutHarness({ serverId }: { serverId: string | null }) {
  useObjectWindowServerLayout(serverId);
  return null;
}

function setupStores({ flag = true }: { flag?: boolean } = {}) {
  const ensureChannelSpy = vi.fn(async (id: string) =>
    [GENERAL_CH, DESIGN_CH, ALICE_DM, NOVA_LOUNGE].find((c) => c.id === id) ?? null,
  );
  Object.assign(api, {
    get: async (url: string) => {
      if (url.startsWith("/announcements/")) return { data: { announcements: [] }, headers: {} };
      if (url === "/messages/context/reply-unread") {
        return {
          data: {
            messages: [makeMessage({ id: "reply-unread", channelId: "thread-1", seq: 1, content: "unread reply" })],
            hasOlder: false,
            hasNewer: true,
            historyLimited: false,
          },
          headers: {},
        };
      }
      if (url.startsWith("/messages/channel/thread-1")) {
        return {
          data: {
            messages: [
              makeMessage({ id: "reply-unread", channelId: "thread-1", seq: 1, content: "unread reply" }),
              makeMessage({ id: "reply-latest", channelId: "thread-1", seq: 2, content: "latest reply" }),
            ],
            historyLimited: false,
          },
          headers: {},
        };
      }
      if (url.startsWith("/messages/channel/thread-dm")) {
        return {
          data: {
            messages: [makeMessage({ id: "dm-reply-1", channelId: "thread-dm", seq: 1, content: "dm thread reply" })],
            historyLimited: false,
          },
          headers: {},
        };
      }
      if (url.startsWith("/messages/channel/thread-lounge")) {
        return {
          data: {
            messages: [makeMessage({ id: "lounge-reply-1", channelId: "thread-lounge", seq: 1, content: "lounge thread reply" })],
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
      if (url.includes("/files")) return { data: { files: [] }, headers: {} };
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
    current: SERVER_1,
    servers: [SERVER_1, SERVER_2],
    members: [{ id: "user-alice", name: "alice", displayName: "Alice", avatarUrl: null, role: "member" }] as never,
    sidebarOrder: { ...DEFAULT_SIDEBAR_ORDER },
  } as never);
  setServerFeatureFlagForTests("server-1", CHAT_OBJECT_WINDOW_FLAG_KEY, flag);
  setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  useAgentStore.setState({ agents: [NOVA_AGENT] });
  useChannelStore.setState({
    channels: [GENERAL_CH, DESIGN_CH],
    dmChannels: [ALICE_DM],
    loungeChannels: [NOVA_LOUNGE],
    channelActivity: {},
    loading: false,
    dmsLoading: false,
    ensureChannel: ensureChannelSpy,
  } as never);
  useMessageStore.setState({
    currentUserId: "user-me",
    currentChannelId: "ch-1",
    isNearBottom: true,
    unreadCounts: {},
    channelMessages: {
      "ch-1": [makeMessage({ id: "msg-1", channelId: "ch-1", seq: 1 })],
      "dm-alice": [makeMessage({ id: "msg-dm", channelId: "dm-alice", seq: 1, content: "dm root" })],
      "lounge-nova": [makeMessage({ id: "msg-lounge", channelId: "lounge-nova", seq: 1, content: "lounge root" })],
    },
  });
  useThreadStore.setState({
    openParentChannelId: null,
    openParentMessageId: null,
    openThreadChannelId: null,
    summaries: {
      "msg-1": {
        threadChannelId: "thread-1",
        replyCount: 2,
        lastReplyAt: "2026-11-22T12:05:00.000Z",
        participantIds: ["user-alice", "user-bob"],
        unreadCount: 1,
        firstUnreadMessageId: "reply-unread",
      },
      "msg-dm": {
        threadChannelId: "thread-dm",
        replyCount: 1,
        lastReplyAt: "2026-11-22T12:05:00.000Z",
        participantIds: ["user-alice"],
        unreadCount: 0,
        firstUnreadMessageId: null,
      },
      "msg-lounge": {
        threadChannelId: "thread-lounge",
        replyCount: 1,
        lastReplyAt: "2026-11-22T12:05:00.000Z",
        participantIds: ["agent-nova"],
        unreadCount: 0,
        firstUnreadMessageId: null,
      },
    },
    replyScopes: {},
  } as never);
  useInboxStore.setState({
    items: [THREAD_INBOX_ITEM, TASK_THREAD_INBOX_ITEM, CHANNEL_INBOX_ITEM, OBJECT_INBOX_ITEM],
    groups: [],
    filter: "all",
    scope: null,
    channelFilterId: null,
    loading: false,
    loadingMore: false,
    hasMore: false,
    loaded: true,
    totalCount: 4,
    totalUnreadCount: 2,
    activeUnreadCount: 2,
    objectCount: 1,
    objectUnreadCount: 1,
    loadInbox: async () => {},
  } as never);
  return { ensureChannelSpy };
}

afterEach(() => {
  cleanup();
  cancelInboxBackgroundRefresh();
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
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  useInboxStore.setState(useInboxStore.getInitialState(), true);
  useSearchContentStore.setState(useSearchContentStore.getInitialState(), true);
  useServerStore.setState({ current: null, servers: [], members: [], sidebarOrder: DEFAULT_SIDEBAR_ORDER } as never);
  setToastManager(null);
  delete (window as unknown as BridgeHost).raftDesktop;
  window.matchMedia = originalMatchMedia;
  vi.restoreAllMocks();
  for (const child of createdWindows.splice(0)) child.close();
});

test("thread window frame title i18n key exists and localizes {place} across all 8 locales", () => {
  assert.equal(en["objectWindow.thread.frameTitle"], "Thread in {place}");
  assert.equal(en["objectWindow.thread.frameTitle"].includes(en["message.threadPanel.thread"]), true);
  for (const [locale, catalog] of [
    ["zh-cn", zhCn],
    ["zh-tw", zhTw],
    ["ja", ja],
    ["ko", ko],
    ["es", es],
    ["pt-br", ptBr],
    ["ru", ru],
  ] as const) {
    const value = catalog["objectWindow.thread.frameTitle"];
    assert.equal(typeof value, "string", `${locale} must define objectWindow.thread.frameTitle`);
    assert.equal(value.includes("{place}"), true, `${locale} must interpolate {place}`);
    assert.notEqual(value, en["objectWindow.thread.frameTitle"], `${locale} must localize frameTitle`);
    const threadTerm = catalog["message.threadPanel.thread"];
    assert.equal(
      typeof threadTerm === "string" && value.includes(threadTerm),
      true,
      `${locale} frameTitle ${JSON.stringify(value)} must use catalog term ${JSON.stringify(threadTerm)}`,
    );
  }
});

test("flag-off leaves MessageItem, ThreadOverflowMenu, and Activity InboxContextMenu/clicks unchanged", async () => {
  installDeskMatchMedia();
  installBridge("darwin", true);
  stubWindowOpen();
  setupStores({ flag: false });
  useThreadStore.setState({
    openParentChannelId: "ch-1",
    openParentMessageId: "msg-1",
    openThreadChannelId: "thread-1",
  });

  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        <ServerLayoutHarness serverId="server-1" />
        <MessageItem
          message={makeMessage()}
          channels={[GENERAL_CH]}
          threadSummary={useThreadStore.getState().summaries["msg-1"]}
          mentionMap={new Map()}
        />
        <AuthenticatedThreadPanel presentation="side" />
        <ThreadsInbox />
        <AppObjectWindows />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });

  // Side thread overflow menu has NO "Open in new window" when flag is off.
  await act(async () => {
    fireEvent.click(await screen.findByTestId("thread-overflow-trigger"));
  });
  await screen.findByTestId("thread-overflow-menu");
  assert.ok(screen.queryByTestId("thread-overflow-open-in-new-window") === null);

  // Activity context menu keeps its 184px minimum (grows to fit, capped by the window) and has NO "Open in new window".
  const threadRow = document.querySelector<HTMLElement>('[data-inbox-key="thread:thread-1"]')!;
  await act(async () => {
    fireEvent.contextMenu(threadRow);
  });
  const actMenu = await screen.findByTestId("activity-context-menu");
  assert.ok(actMenu.className.includes("min-w-[184px]"));
  assert.ok(actMenu.className.includes("max-w-(--available-width)"));
  assert.ok(screen.queryByTestId("activity-ctx-open-in-new-window") === null);

  // Cmd+Click on reply badge opens in main threadStore rather than creating any object window.
  useThreadStore.getState().closeThread();
  const badge = screen.getByTestId("message-thread-replies-badge");
  await act(async () => {
    fireEvent.click(badge, { metaKey: true });
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 0);
  assert.equal(useThreadStore.getState().openParentMessageId, "msg-1");
});

test("Message reply badge and inline replies Cmd/Ctrl+Click filter modifiers and open deduplicated Thread window", async () => {
  installDeskMatchMedia();
  const { raise } = installBridge("darwin", true);
  stubWindowOpen();
  setupStores({ flag: true });

  const message = makeMessage();
  const renderView = () => render(
    <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
      <ServerLayoutHarness serverId="server-1" />
      <MessageItem
        message={message}
        channels={[GENERAL_CH]}
        threadSummary={useThreadStore.getState().summaries["msg-1"]}
        mentionMap={new Map()}
      />
      <AppObjectWindows />
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );

  await act(async () => {
    renderView();
  });

  const badge = screen.getByTestId("message-thread-replies-badge");
  // Reject wrong modifiers: Alt, Shift, and Ctrl on macOS.
  for (const init of [
    { metaKey: true, altKey: true },
    { metaKey: true, shiftKey: true },
    { ctrlKey: true },
  ]) {
    await act(async () => {
      fireEvent.click(badge, init);
    });
    assert.equal(useObjectWindowStore.getState().windows.size, 0);
    useThreadStore.getState().closeThread();
  }

  // Valid Cmd+Click on macOS opens kind: "thread" window while leaving an unrelated main thread open,
  // then closes a matching in-app thread to avoid two composers clobbering one draft.
  useThreadStore.setState({
    openParentChannelId: "ch-2",
    openParentMessageId: "msg-other",
    openThreadChannelId: "thread-other",
  });
  await act(async () => {
    fireEvent.click(badge, { metaKey: true });
  });
  assert.equal(useThreadStore.getState().openParentMessageId, "msg-other");
  assert.equal(useObjectWindowStore.getState().windows.size, 1);
  const firstEntry = [...useObjectWindowStore.getState().windows.values()][0]!;
  assert.equal(firstEntry.kind, THREAD_OBJECT_WINDOW_KIND);
  assert.equal(firstEntry.key, threadWindowKey("ch-1", "msg-1"));
  assert.ok(firstEntry.openedFrom?.deref() === badge);
  act(() => {
    closeObjectWindow(firstEntry.name);
  });

  // Opening the SAME thread via reply badge Cmd+Click closes the matching main side thread.
  useThreadStore.setState({
    openParentChannelId: "ch-1",
    openParentMessageId: "msg-1",
    openThreadChannelId: "thread-1",
  });
  await act(async () => {
    fireEvent.click(badge, { metaKey: true });
  });
  assert.equal(useThreadStore.getState().openParentMessageId, null);
  assert.equal(useObjectWindowStore.getState().windows.size, 1);
  const winEntry = [...useObjectWindowStore.getState().windows.values()][0]!;

  // Hydrate inline reply preview surface and verify Cmd+Click raises existing thread window
  // AND still closes a matching open main side thread.
  await act(async () => {
    useThreadStore.getState().hydrateSummariesWithReplyScopes(
      useThreadStore.getState().summaries,
      {
        "msg-1": {
          threadChannelId: "thread-1",
          replyCount: 2,
          lastReplyAt: "2026-11-22T12:05:00.000Z",
          unreadCount: 1,
          firstUnreadMessageId: "reply-unread",
          replies: [
            {
              messageId: "reply-unread",
              senderId: "user-bob",
              senderType: "user",
              senderName: "Bob",
              senderDisplayName: "Bob",
              preview: "unread reply",
              createdAt: "2026-11-22T12:04:00.000Z",
            },
          ],
        },
      } as never,
    );
  });
  const inlineStrip = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-message-affordance="inline-thread-replies"]');
    assert.ok(el !== null);
    return el;
  });
  raise.mockClear();
  useThreadStore.setState({
    openParentChannelId: "ch-1",
    openParentMessageId: "msg-1",
    openThreadChannelId: "thread-1",
  });
  await act(async () => {
    fireEvent.click(inlineStrip, { metaKey: true });
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 1);
  assert.deepEqual(raise.mock.calls, [[winEntry.name]]);
  assert.equal(useThreadStore.getState().openParentMessageId, null);
});

test("Standalone Thread window renders Direction-A bar, non-duplicated header, Esc immunity, View in channel, and Open in main window", async () => {
  installDeskMatchMedia();
  const { raise } = installBridge("darwin", true);
  stubWindowOpen();
  setupStores({ flag: true });

  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        <Where />
        <ServerLayoutHarness serverId="server-1" />
        <AppObjectWindows />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });

  await act(async () => {
    assert.equal(openThreadInWindow("ch-1", "msg-1", {
      threadChannelId: "thread-1",
      focusedMessageId: "reply-unread",
      parentRouteKind: "channel",
    }), true);
  });

  const threadWin = [...useObjectWindowStore.getState().windows.values()][0]!;
  const childDom = within(threadWin.doc.body);

  await waitFor(() => {
    assert.ok(childDom.queryByTestId("thread-window-frame-bar") !== null);
    assert.ok(childDom.queryByText("unread reply") !== null);
  });

  const frameBar = childDom.getByTestId("thread-window-frame-bar");
  assert.ok(frameBar.textContent?.includes("Thread in #general"));
  assert.ok(frameBar.className.split(/\s+/).includes("h-[36px]"));
  assert.ok(frameBar.className.split(/\s+/).includes("border-b"));
  assert.ok(frameBar.querySelector('[data-slot="icon-tile"][data-size="sm"]') !== null);
  assert.ok(frameBar.querySelector("button, a, input, [tabindex]") === null);
  assert.equal(threadWin.doc.title, "Thread in #general · Server 1");

  // Header inside main pane omits duplicated "Thread" title, #general subtitle, X close, and "Open in new window".
  const mainPane = childDom.getByTestId("thread-window-main-pane");
  const paneDom = within(mainPane);
  assert.ok(paneDom.queryByTestId("thread-title-default") === null);
  assert.ok(paneDom.queryByTestId("thread-header-subtitle") === null);
  assert.ok(paneDom.queryByTestId("thread-header-channel-link") === null);
  assert.ok(paneDom.queryByTestId("thread-close") === null);
  assert.ok(paneDom.queryByTestId("thread-window-open-in-main") !== null);
  assert.equal(useThreadStore.getState().openParentMessageId, null);

  await act(async () => {
    fireEvent.click(paneDom.getByTestId("thread-overflow-trigger"));
  });
  await childDom.findByTestId("thread-overflow-menu");
  assert.ok(childDom.queryByTestId("thread-overflow-open-in-new-window") === null);

  // View in channel navigates main to parent ?msg= while keeping standalone Thread window open.
  await act(async () => {
    fireEvent.click(childDom.getByTestId("thread-overflow-view-in-channel"));
  });
  assert.ok(raise.mock.calls.some((args) => args[0] === "main"));
  await waitFor(() => {
    assert.equal(screen.getByTestId("where").textContent, "/s/server-1/channel/ch-1?msg=msg-1");
  });
  assert.equal(useObjectWindowStore.getState().windows.has(threadWin.name), true);

  // Escape inside standalone Thread window must NOT close it AND must NOT close main's open side thread.
  await act(async () => {
    useThreadStore.setState({
      openParentChannelId: "ch-2",
      openParentMessageId: "msg-other",
      openThreadChannelId: "thread-other",
    });
  });
  const openInMainBtn = paneDom.getByTestId("thread-window-open-in-main");
  openInMainBtn.focus();
  await act(async () => {
    fireEvent.keyDown(openInMainBtn, { key: "Escape" });
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal(useObjectWindowStore.getState().windows.has(threadWin.name), true);
  assert.equal(useThreadStore.getState().openParentMessageId, "msg-other");
  await act(async () => {
    useThreadStore.getState().closeThread();
  });

  // Unconsumed focus preserved in Open in main window (?thread=ch-1:msg-1&msg=reply-unread).
  raise.mockClear();
  await act(async () => {
    fireEvent.click(openInMainBtn);
  });
  assert.deepEqual(raise.mock.calls, [["main"]]);
  await waitFor(() => {
    const url = new URL(screen.getByTestId("where").textContent!, "https://app.slock.ai");
    assert.equal(url.pathname, "/s/server-1/channel/ch-1");
    assert.equal(url.searchParams.get("thread"), "ch-1:msg-1");
    assert.equal(url.searchParams.get("msg"), "reply-unread");
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 0);

  // Re-open with unconsumed focus, consume it via Jump-to-latest button, then Open in main omits stale &msg=.
  await act(async () => {
    assert.equal(openThreadInWindow("ch-1", "msg-1", {
      threadChannelId: "thread-1",
      focusedMessageId: "reply-unread",
      parentRouteKind: "channel",
    }), true);
  });
  const secondWin = [...useObjectWindowStore.getState().windows.values()][0]!;
  const secondDom = within(secondWin.doc.body);
  const bottomBtn = await waitFor(() => {
    const btn = secondDom.getByTestId("thread-bottom-controls").querySelector("button");
    assert.ok(btn !== null);
    return btn;
  });
  await act(async () => {
    fireEvent.click(bottomBtn);
  });
  await waitFor(() => assert.ok(secondDom.queryByText("latest reply") !== null));
  await act(async () => {
    fireEvent.click(secondDom.getByTestId("thread-window-open-in-main"));
  });
  await waitFor(() => {
    assert.equal(screen.getByTestId("where").textContent, "/s/server-1/channel/ch-1?thread=ch-1%3Amsg-1");
  });

  // DM and Lounge thread frame titles format cleanly.
  await act(async () => {
    assert.equal(openThreadInWindow("dm-alice", "msg-dm", { threadChannelId: "thread-dm", parentRouteKind: "dm" }), true);
    assert.equal(openThreadInWindow("lounge-nova", "msg-lounge", { threadChannelId: "thread-lounge", parentRouteKind: "channel" }), true);
  });
  const dmThreadWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "dm-alice:msg-dm")!;
  const loungeThreadWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "lounge-nova:msg-lounge")!;
  await waitFor(() => {
    assert.equal(dmThreadWin.doc.title, "Thread in @Alice · Server 1");
    assert.equal(loungeThreadWin.doc.title, "Thread in Nova's Lounge · Server 1");
  });
});

test("Side thread pop-out closes main side thread and Chat window local thread pane, and Activity Ctrl+Click/context menu returns focus", async () => {
  installDeskMatchMedia();
  const { raise } = installBridge("linux", true);
  stubWindowOpen();
  setupStores({ flag: true });

  useThreadStore.setState({
    openParentChannelId: "ch-1",
    openParentMessageId: "msg-1",
    openThreadChannelId: "thread-1",
    focusedMessageId: "reply-unread",
  });

  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        <ServerLayoutHarness serverId="server-1" />
        <AuthenticatedThreadPanel presentation="side" />
        <ThreadsInbox />
        <AppObjectWindows />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });

  // Pop out main side thread -> opens Thread object window (preserving pending reply focus) and closes main side thread.
  await act(async () => {
    fireEvent.click(await screen.findByTestId("thread-overflow-trigger"));
  });
  await act(async () => {
    fireEvent.click(await screen.findByTestId("thread-overflow-open-in-new-window"));
  });
  await waitFor(() => {
    assert.equal(useThreadStore.getState().openParentMessageId, null);
    assert.equal(useObjectWindowStore.getState().windows.size, 1);
  });
  const firstThreadWin = [...useObjectWindowStore.getState().windows.values()][0]!;
  assert.equal(firstThreadWin.key, "ch-1:msg-1");
  assert.equal((firstThreadWin.payload as { focusedMessageId?: string }).focusedMessageId, "reply-unread");

  // Open a Chat object window, open its local side thread: Esc closes ONLY that local thread pane (not main threadStore).
  await act(async () => {
    assert.equal(openChatInWindow("ch-1"), true);
  });
  const chatWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.kind === "chat")!;
  const chatDom = within(chatWin.doc.body);
  await act(async () => {
    fireEvent.click(await chatDom.findByTestId("message-thread-replies-badge"));
  });
  const initialLocalPane = await chatDom.findByTestId("chat-window-thread-pane");
  useThreadStore.setState({
    openParentChannelId: "ch-2",
    openParentMessageId: "msg-other",
    openThreadChannelId: "thread-other",
  });
  const localCloseBtn = within(initialLocalPane).getByTestId("thread-close");
  localCloseBtn.focus();
  await act(async () => {
    fireEvent.keyDown(localCloseBtn, { key: "Escape" });
    await Promise.resolve();
    await Promise.resolve();
  });
  await waitFor(() => {
    assert.ok(chatDom.queryByTestId("chat-window-thread-pane") === null);
  });
  assert.equal(useThreadStore.getState().openParentMessageId, "msg-other");
  useThreadStore.getState().closeThread();

  // Re-open local side thread and pop THAT out via ⋯ -> closes ONLY local thread pane.
  await act(async () => {
    fireEvent.click(await chatDom.findByTestId("message-thread-replies-badge"));
  });
  const chatThreadPane = await chatDom.findByTestId("chat-window-thread-pane");
  raise.mockClear();
  await act(async () => {
    fireEvent.click(within(chatThreadPane).getByTestId("thread-overflow-trigger"));
  });
  await act(async () => {
    fireEvent.click(within(chatWin.doc.body).getByTestId("thread-overflow-open-in-new-window"));
  });
  await waitFor(() => {
    assert.ok(chatDom.queryByTestId("chat-window-thread-pane") === null);
  });
  assert.equal(useObjectWindowStore.getState().windows.has(chatWin.name), true);
  assert.equal(useObjectWindowStore.getState().windows.has(firstThreadWin.name), true);
  assert.deepEqual(raise.mock.calls, [[firstThreadWin.name]]);

  // Opening/raising the SAME thread from Activity also closes a matching local side thread inside Chat window.
  await act(async () => {
    fireEvent.click(await chatDom.findByTestId("message-thread-replies-badge"));
  });
  await chatDom.findByTestId("chat-window-thread-pane");
  const threadRow = document.querySelector<HTMLElement>('[data-inbox-key="thread:thread-1"]')!;
  const threadTrigger = within(threadRow).getByTestId("inbox-row-open");
  await act(async () => {
    fireEvent.click(threadTrigger, { ctrlKey: true });
  });
  await waitFor(() => {
    assert.ok(chatDom.queryByTestId("chat-window-thread-pane") === null);
  });

  // Close existing Thread & Chat windows, then verify Activity Ctrl+Click/context menu width, order, icon, focus return, and draft dedupe.
  act(() => {
    closeObjectWindow(firstThreadWin.name);
    closeObjectWindow(chatWin.name);
  });

  const taskRow = document.querySelector<HTMLElement>('[data-inbox-key="thread:thread-task"]')!;
  const taskTrigger = within(taskRow).getByTestId("inbox-row-open");
  await act(async () => {
    fireEvent.click(taskTrigger, { ctrlKey: true });
    // Wait past handleActivate's 220ms single-click preview timer so it cannot fire later mid-test.
    await new Promise((resolve) => setTimeout(resolve, 260));
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 0, "task conversation row must not open in object window");
  useSearchContentStore.getState().close();

  // Right-click task & object rows: no "Open in new window", consistent min-w-72 width when flag is enabled.
  await act(async () => {
    fireEvent.contextMenu(taskRow);
  });
  const taskMenu = await screen.findByTestId("activity-context-menu");
  assert.ok(taskMenu.className.includes("min-w-72"));
  assert.equal(taskMenu.className.includes("w-60"), false);
  assert.equal(taskMenu.className.includes("min-w-60"), false);
  assert.ok(screen.queryByTestId("activity-ctx-open-in-new-window") === null);

  const objRow = document.querySelector<HTMLElement>('[data-inbox-key="object:artifact:art-1"]')!;
  await act(async () => {
    fireEvent.contextMenu(objRow);
  });
  const objMenu = await screen.findByTestId("activity-context-menu");
  assert.ok(objMenu.className.includes("min-w-72"));
  assert.equal(objMenu.className.includes("w-60"), false);
  assert.equal(objMenu.className.includes("min-w-60"), false);
  assert.ok(screen.queryByTestId("activity-ctx-open-in-new-window") === null);

  // Right-click thread row: "Open in new window" appears LAST after a separator, with icon + Ctrl+Click hint;
  // unrelated detail slot stays open while focus returns on window close.
  useSearchContentStore.getState().open({ kind: "thread", id: "thread-other" });
  await act(async () => {
    fireEvent.contextMenu(threadRow);
  });
  const threadMenu = await screen.findByTestId("activity-context-menu");
  assert.ok(threadMenu.className.includes("min-w-72"));
  assert.equal(threadMenu.className.includes("w-60"), false);
  assert.equal(threadMenu.className.includes("min-w-60"), false);
  const ctxItem = within(threadMenu).getByTestId("activity-ctx-open-in-new-window");
  const threadMenuItems = within(threadMenu).getAllByRole("menuitem");
  assert.ok(threadMenuItems[threadMenuItems.length - 1] === ctxItem);
  assert.equal(ctxItem.previousElementSibling?.getAttribute("role"), "separator");
  assert.ok(ctxItem.querySelector("svg") !== null);
  assert.ok(ctxItem.textContent?.includes("Ctrl+Click"));
  await act(async () => {
    fireEvent.click(ctxItem);
  });
  assert.equal(useSearchContentStore.getState().slot?.id, "thread-other");
  const actThreadWin = [...useObjectWindowStore.getState().windows.values()][0]!;
  assert.equal(actThreadWin.kind, THREAD_OBJECT_WINDOW_KIND);
  assert.equal(actThreadWin.key, "ch-1:msg-1");
  assert.ok(actThreadWin.openedFrom?.deref() === threadTrigger);
  act(() => {
    closeObjectWindow(actThreadWin.name);
  });
  assert.ok(document.activeElement === threadTrigger);

  // Opening the SAME thread via Activity context menu closes both matching side thread and Activity detail slot.
  useThreadStore.setState({
    openParentChannelId: "ch-1",
    openParentMessageId: "msg-1",
    openThreadChannelId: "thread-1",
  });
  useSearchContentStore.getState().open({ kind: "thread", id: "thread-1" });
  await act(async () => {
    fireEvent.contextMenu(threadRow);
  });
  await act(async () => {
    fireEvent.click(await screen.findByTestId("activity-ctx-open-in-new-window"));
  });
  assert.equal(useThreadStore.getState().openParentMessageId, null);
  assert.equal(useSearchContentStore.getState().slot, null);
  act(() => {
    closeObjectWindow([...useObjectWindowStore.getState().windows.values()][0]!.name);
  });

  // Same via Activity Ctrl+Click.
  useThreadStore.setState({
    openParentChannelId: "ch-1",
    openParentMessageId: "msg-1",
    openThreadChannelId: "thread-1",
  });
  useSearchContentStore.getState().open({ kind: "thread", id: "thread-1" });
  await act(async () => {
    fireEvent.click(threadTrigger, { ctrlKey: true });
  });
  assert.equal(useThreadStore.getState().openParentMessageId, null);
  assert.equal(useSearchContentStore.getState().slot, null);
  act(() => {
    closeObjectWindow([...useObjectWindowStore.getState().windows.values()][0]!.name);
  });

  // Right-click muteable Activity Channel row: "Open in new window" appears LAST after Mute Activity + separator;
  // Ctrl+Click opens Chat object window.
  const chRow = document.querySelector<HTMLElement>('[data-inbox-key="channel:ch-2"]')!;
  const chTrigger = within(chRow).getByTestId("inbox-row-open");
  await act(async () => {
    fireEvent.contextMenu(chRow);
  });
  const chMenu = await screen.findByTestId("activity-context-menu");
  const chOpenItem = within(chMenu).getByTestId("activity-ctx-open-in-new-window");
  const chMenuItems = within(chMenu).getAllByRole("menuitem");
  assert.ok(chMenuItems[chMenuItems.length - 1] === chOpenItem);
  assert.equal(chOpenItem.previousElementSibling?.getAttribute("role"), "separator");
  assert.ok(chOpenItem.querySelector("svg") !== null);
  await act(async () => {
    fireEvent.click(chTrigger, { ctrlKey: true });
  });
  const actChatWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.kind === "chat")!;
  assert.equal(actChatWin.key, "ch-2");
});

test("exceeding MAX_OBJECT_WINDOWS shows toast and leaves side thread and Activity untouched", async () => {
  installDeskMatchMedia();
  installBridge("darwin", true);
  stubWindowOpen();
  setupStores({ flag: true });

  const toasts: Array<{ title: string; type?: string }> = [];
  setToastManager({ add: (t) => { toasts.push({ title: t.title, type: t.type }); } });

  useThreadStore.setState({
    openParentChannelId: "ch-1",
    openParentMessageId: "msg-1",
    openThreadChannelId: "thread-1",
  });

  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        <ServerLayoutHarness serverId="server-1" />
        <MessageItem
          message={makeMessage()}
          channels={[GENERAL_CH]}
          threadSummary={useThreadStore.getState().summaries["msg-1"]}
          mentionMap={new Map()}
        />
        <AuthenticatedThreadPanel presentation="side" />
        <ThreadsInbox />
        <AppObjectWindows />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });

  await act(async () => {
    for (let i = 0; i < MAX_OBJECT_WINDOWS; i += 1) {
      assert.equal(openChatInWindow(`fill-${i}`), true);
    }
  });
  assert.equal(useObjectWindowStore.getState().windows.size, MAX_OBJECT_WINDOWS);

  // 1) Cmd+Click on reply badge shows max-windows toast and does not replace main threadStore.
  useThreadStore.getState().closeThread();
  await act(async () => {
    fireEvent.click(screen.getByTestId("message-thread-replies-badge"), { metaKey: true });
  });
  assert.equal(useObjectWindowStore.getState().windows.size, MAX_OBJECT_WINDOWS);
  assert.equal(useThreadStore.getState().openParentMessageId, null);
  assert.equal(toasts.at(-1)?.title, `You can open up to ${MAX_OBJECT_WINDOWS} windows at once`);

  // 2) Pop-out from open side thread shows toast AND keeps side thread open.
  await act(async () => {
    await useThreadStore.getState().openThread({
      parentChannelId: "ch-1",
      parentMessageId: "msg-1",
      initialThreadChannelId: "thread-1",
    });
  });
  await act(async () => {
    fireEvent.click(await screen.findByTestId("thread-overflow-trigger"));
  });
  await act(async () => {
    fireEvent.click(await screen.findByTestId("thread-overflow-open-in-new-window"));
  });
  assert.equal(useObjectWindowStore.getState().windows.size, MAX_OBJECT_WINDOWS);
  assert.equal(useThreadStore.getState().openParentMessageId, "msg-1");
  assert.equal(toasts.length, 2);

  // 3) Cmd+Click on Activity row shows toast AND leaves matching open side/detail thread untouched.
  useSearchContentStore.getState().open({ kind: "thread", id: "thread-1" });
  const threadRow = document.querySelector<HTMLElement>('[data-inbox-key="thread:thread-1"]')!;
  await act(async () => {
    fireEvent.click(within(threadRow).getByTestId("inbox-row-open"), { metaKey: true });
  });
  assert.equal(useObjectWindowStore.getState().windows.size, MAX_OBJECT_WINDOWS);
  assert.equal(useThreadStore.getState().openParentMessageId, "msg-1");
  assert.equal(useSearchContentStore.getState().slot?.id, "thread-1");
  assert.equal(toasts.length, 3);
});

test("Server switch and leaving MainLayout keep Thread window alive with placeholder, auto-recover, and guard left-server openInMain", async () => {
  installDeskMatchMedia();
  const { raise } = installBridge("darwin", true);
  stubWindowOpen();
  const { ensureChannelSpy } = setupStores({ flag: true });

  function AppHarness({ userKey, layoutServerId }: { userKey: string | null; layoutServerId: string | null }) {
    return (
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        <Where />
        {layoutServerId ? <ServerLayoutHarness serverId={layoutServerId} /> : null}
        {userKey ? <AppObjectWindows key={userKey} /> : null}
      </MemoryRouter>
    );
  }

  const { rerender } = await act(async () =>
    render(<AppHarness userKey="user-me" layoutServerId="server-1" />, { wrapper: TestIntlProvider }),
  );

  await act(async () => {
    assert.equal(openThreadInWindow("ch-1", "msg-1", { threadChannelId: "thread-1", parentRouteKind: "channel" }), true);
  });
  const threadWin = [...useObjectWindowStore.getState().windows.values()][0]!;
  const threadDom = within(threadWin.doc.body);
  await waitFor(() => {
    assert.equal(threadWin.doc.title, "Thread in #general · Server 1");
    assert.ok(threadDom.queryByText("unread reply") !== null);
  });

  // Unmounting MainLayout (e.g. /servers) switches to placeholder while preserving frame title.
  ensureChannelSpy.mockClear();
  await act(async () => {
    rerender(<AppHarness userKey="user-me" layoutServerId={null} />);
  });
  await waitFor(() => {
    assert.ok(threadDom.queryByTestId("object-window-other-server") !== null);
  });
  assert.ok(threadDom.getByTestId("thread-window-frame-bar").textContent?.includes("Thread in #general"));
  assert.equal(threadWin.doc.title, "Thread in #general · Server 1");
  const switchBtn = threadDom.getByTestId("object-window-switch-server");
  assert.ok(switchBtn.className.includes("border-line-strong"));
  assert.equal(ensureChannelSpy.mock.calls.length, 0);

  // Switch back to Server 1 -> auto-recovers live thread content.
  await act(async () => {
    rerender(<AppHarness userKey="user-me" layoutServerId="server-1" />);
  });
  await waitFor(() => {
    assert.ok(threadDom.queryByTestId("object-window-other-server") === null);
    assert.ok(threadDom.queryByText("unread reply") !== null);
  });

  // Switch main to Server 2 -> placeholder appears; clicking Switch navigates main to /s/server-1.
  await act(async () => {
    useServerStore.setState({ current: SERVER_2 } as never);
    useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [] } as never);
    rerender(<AppHarness userKey="user-me" layoutServerId="server-2" />);
  });
  await waitFor(() => {
    assert.ok(threadDom.queryByTestId("object-window-other-server") !== null);
  });
  await act(async () => {
    fireEvent.click(threadDom.getByTestId("object-window-switch-server"));
  });
  await waitFor(() => {
    assert.equal(screen.getByTestId("where").textContent, "/s/server-1");
  });

  // After leaving Server 1, switch button disappears and Open in main window raises main without navigating to left server.
  await act(async () => {
    useServerStore.setState({ servers: [SERVER_2] } as never);
  });
  await waitFor(() => {
    assert.ok(threadDom.queryByTestId("object-window-switch-server") === null);
  });
  raise.mockClear();
  await act(async () => {
    openObjectWindowInMain(threadWin.name);
  });
  assert.deepEqual(raise.mock.calls, [["main"]]);
  assert.equal(screen.getByTestId("where").textContent, "/s/server-1");
});
