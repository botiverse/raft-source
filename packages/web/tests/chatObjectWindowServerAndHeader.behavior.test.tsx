/**
 * Chat & Artifact object windows follow-up (#proj-workspace:#377 #5/#6):
 * - #5 Server switch keeps Chat & Artifact object windows open above MainLayout,
 *      preserves frame bar title/icon, shows owning-server placeholder +
 *      "Switch to {server}", skips cross-server fetches, and auto-recovers on switch back;
 *      sign-out / account switch closes all object windows.
 * - #6 Chat object window header restores Tasks & Files toggles (rendered locally
 *      in the window's right column, isolated from main ChannelSideArea) and
 *      profile entry for Human DM, Agent DM, and Agent Lounge.
 */
import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { vi } from "vitest";
import { WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, asArtifactId } from "@botiverse/raft-shared";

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
const { default: ChannelSideArea } = await import("../src/components/task/ChannelSideArea");
const { useAgentStore } = await import("../src/store/agentStore");
import type { Agent } from "../src/store/agentStore";
const { useAuthStore } = await import("../src/store/authStore");
import type { User } from "../src/store/authStore";
const { useChannelSideCardStore } = await import("../src/store/channelSideCardStore");
const { useChannelStore } = await import("../src/store/channelStore");
import type { Channel } from "../src/store/channelStore";
const { DEFAULT_SIDEBAR_ORDER } = await import("../src/store/events/serverEvents");
const { useMessageStore } = await import("../src/store/messageStore");
import type { Message } from "../src/store/messageStore";
const { useProfileStore } = await import("../src/store/profileStore");
const { useImageLightboxStore } = await import("../src/store/imageLightboxStore");
const { registerArtifactShell, useArtifactViewerStore } = await import("../src/apps/artifacts/artifactViewerStore");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { useTaskStore } = await import("../src/store/taskStore");
import type { Task } from "../src/store/taskStore";
const { useThreadStore } = await import("../src/store/threadStore");
const {
  AGENT_LOUNGE_FLAG_KEY,
  CHAT_OBJECT_WINDOW_FLAG_KEY,
  resetServerFeatureFlagsForTests,
  setServerFeatureFlagForTests,
} = await import("../src/store/serverFeatureFlags");
const { setArtifactSourceForTests } = await import("../src/apps/artifacts/artifactSource");
const { fakeArtifactSource, resetFakeArtifactSourceForTests } = await import("../src/apps/artifacts/fakeArtifactSource");
const { ARTIFACT_OBJECT_WINDOW_KIND, openArtifactInWindow } = await import("../src/apps/artifacts/artifactWindowOpening");
const { accessTokenFor, signInReaderForTests, signOutReaderForTests } = await import("./helpers/artifactReader");
const { ChatPanel } = await import("../src/features/channel/ChatPanel");
const { requestComposerTaskMode } = await import("../src/features/composer/composerTaskMode");
const { default: ChannelTasksPanel } = await import("../src/components/task/ChannelTasksPanel");
await import("../src/apps/artifacts/ArtifactViewer");
await import("../src/components/message/ChannelFilesPanel");
await import("../src/components/task/CreateTaskDialog");
const { en } = await import("../src/i18n/messages/en");
const { zhCn } = await import("../src/i18n/messages/zh-cn");
const { zhTw } = await import("../src/i18n/messages/zh-tw");
const { ja } = await import("../src/i18n/messages/ja");
const { ko } = await import("../src/i18n/messages/ko");
const { es } = await import("../src/i18n/messages/es");
const { ptBr } = await import("../src/i18n/messages/pt-br");
const { ru } = await import("../src/i18n/messages/ru");
const { TestIntlProvider } = await import("./helpers/intl");
const { openChatInWindow } = await import("../src/features/objectWindows/chatWindowOpening");
const {
  registerObjectWindowKind,
  useObjectWindowServerLayout,
} = await import("../src/features/objectWindows");
const {
  openObjectWindow,
  openObjectWindowInMain,
  resetObjectWindowsForTests,
  useObjectWindowStore,
} = await import("../src/features/objectWindows/objectWindowStore");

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
const SERVER_2_CH = makeChannel({ id: "ch-s2", serverId: "server-2", name: "other-home", type: "channel" });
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

function installBridge() {
  const raise = vi.fn(async (_target: string) => true);
  (window as unknown as BridgeHost).raftDesktop = {
    platform: "darwin",
    titleBar: "overlay",
    facts: { canOpenNewWindow: false, objectWindows: true },
    objectWindows: {
      raise,
      setReusable: vi.fn(),
      setTitleBarOverlay: vi.fn(),
      setPinchZoom: vi.fn(),
    },
  };
  return { raise };
}

function stubWindowOpen(headWidth?: number) {
  return vi.spyOn(window, "open").mockImplementation(() => {
    const child = new JSDOM("<!doctype html><html><body></body></html>", {
      pretendToBeVisual: true,
    }).window as unknown as ChildWindow;
    child.matchMedia = window.matchMedia;
    child.HTMLElement.prototype.scrollIntoView = () => {};
    child.HTMLElement.prototype.scrollTo = () => {};
    if (headWidth !== undefined) {
      child.HTMLElement.prototype.getBoundingClientRect = () => ({
        width: headWidth,
        height: 44,
        top: 0,
        left: 0,
        right: headWidth,
        bottom: 44,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    }
    createdWindows.push(child);
    return child;
  });
}

function ServerLayoutHarness({ serverId }: { serverId: string | null }) {
  useObjectWindowServerLayout(serverId);
  return null;
}

function Where() {
  const loc = useLocation();
  return <span data-testid="where">{`${loc.pathname}${loc.search}`}</span>;
}

function setupStores() {
  const ensureChannelSpy = vi.fn(async (id: string) =>
    [GENERAL_CH, ALICE_DM, NOVA_DM, NOVA_LOUNGE].find((c) => c.id === id) ?? null,
  );
  Object.assign(api, {
    get: async (url: string) => {
      if (url.startsWith("/announcements/")) return { data: { announcements: [] }, headers: {} };
      if (url.startsWith("/messages/channel/thread-1")) {
        return {
          data: {
            messages: [makeMessage({ id: "reply-1", channelId: "thread-1", seq: 1, content: "thread reply inside window" })],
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
    members: [],
    sidebarOrder: { ...DEFAULT_SIDEBAR_ORDER },
  } as never);
  setServerFeatureFlagForTests("server-1", CHAT_OBJECT_WINDOW_FLAG_KEY, true);
  setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  useAgentStore.setState({ agents: [NOVA_AGENT] });
  useChannelStore.setState({
    channels: [GENERAL_CH],
    dmChannels: [ALICE_DM, NOVA_DM],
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
  return { ensureChannelSpy };
}

afterEach(() => {
  cleanup();
  resetObjectWindowsForTests();
  Object.assign(api, originalApi);
  resetServerFeatureFlagsForTests();
  setArtifactSourceForTests(null);
  resetFakeArtifactSourceForTests();
  signOutReaderForTests();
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
  useTaskStore.setState(useTaskStore.getInitialState(), true);
  useProfileStore.setState(useProfileStore.getInitialState(), true);
  useImageLightboxStore.setState(useImageLightboxStore.getInitialState(), true);
  useArtifactViewerStore.setState(useArtifactViewerStore.getInitialState(), true);
  useServerStore.setState({ current: null, servers: [], members: [], sidebarOrder: DEFAULT_SIDEBAR_ORDER } as never);
  useChannelSideCardStore.setState(useChannelSideCardStore.getInitialState(), true);
  delete (window as unknown as BridgeHost).raftDesktop;
  window.matchMedia = originalMatchMedia;
  vi.restoreAllMocks();
  for (const child of createdWindows.splice(0)) child.close();
});

test("other-server placeholder i18n keys exist across all 8 locales with {server} interpolation", () => {
  for (const [locale, catalog] of [
    ["en", en],
    ["zh-cn", zhCn],
    ["zh-tw", zhTw],
    ["ja", ja],
    ["ko", ko],
    ["es", es],
    ["pt-br", ptBr],
    ["ru", ru],
  ] as const) {
    for (const key of [
      "objectWindow.otherServer.chat",
      "objectWindow.otherServer.artifact",
      "objectWindow.otherServer.switchTo",
      "objectWindow.chat.openProfile",
    ] as const) {
      const value = catalog[key];
      assert.equal(typeof value, "string", `${locale} must define ${key}`);
      if (key !== "objectWindow.chat.openProfile") {
        assert.equal(value.includes("{server}"), true, `${locale} ${key} must interpolate {server}`);
      }
      if (locale !== "en") {
        assert.notEqual(value, en[key], `${locale} ${key} must be localized`);
      }
    }
  }
});

test("server switch keeps Chat object windows alive with preserved title/frame bar, Switch button, auto-recovery, and closes on sign-out", async () => {
  installDeskMatchMedia();
  const { raise } = installBridge();
  stubWindowOpen();
  const { ensureChannelSpy } = setupStores();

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
    assert.equal(openChatInWindow("ch-1"), true);
    assert.equal(openChatInWindow("dm-alice"), true);
    assert.equal(openChatInWindow("dm-nova"), true);
  });
  const chWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "ch-1")!;
  const dmWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "dm-alice")!;
  const novaWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "dm-nova")!;
  const chDom = within(chWin.doc.body);
  const dmDom = within(dmWin.doc.body);

  await waitFor(() => {
    assert.equal(chWin.doc.title, "#general · Server 1");
    assert.equal(dmWin.doc.title, "@Alice · Server 1");
    assert.ok(chDom.queryByText("hello object window") !== null);
  });

  // Open both local Thread AND Tasks card inside Chat window before leaving Server 1.
  await act(async () => {
    fireEvent.click(await chDom.findByTestId("message-thread-replies-badge"));
    fireEvent.click(chDom.getByTestId("channel-tasks-toggle"));
  });
  await chDom.findByTestId("chat-window-thread-pane");
  await chDom.findByText("thread reply inside window");
  await chDom.findByTestId("channel-tasks-panel");

  // Leaving MainLayout (e.g. /servers) stops realtime delivery even if useServerStore.current stays Server 1.
  ensureChannelSpy.mockClear();
  await act(async () => {
    rerender(<AppHarness userKey="user-me" layoutServerId={null} />);
  });
  await waitFor(() => {
    assert.ok(chDom.queryByTestId("object-window-other-server") !== null);
    assert.ok(dmDom.queryByTestId("object-window-other-server") !== null);
  });
  assert.equal(ensureChannelSpy.mock.calls.length, 0);
  await act(async () => {
    rerender(<AppHarness userKey="user-me" layoutServerId="server-1" />);
  });
  await waitFor(() => {
    assert.ok(chDom.queryByTestId("object-window-other-server") === null);
    assert.ok(chDom.queryByTestId("chat-window-thread-pane") !== null);
    assert.ok(chDom.queryByTestId("channel-tasks-panel") !== null);
  });

  // Switch main window to Server 2: server stores reset, leaving Server 1 channels unloaded.
  ensureChannelSpy.mockClear();
  await act(async () => {
    rerender(<AppHarness userKey="user-me" layoutServerId="server-2" />);
    triggerServerReset();
    useServerStore.setState({
      current: SERVER_2,
      servers: [SERVER_1, SERVER_2],
      members: [],
    } as never);
    useAgentStore.setState({ agents: [] });
    useChannelStore.setState({
      channels: [SERVER_2_CH],
      dmChannels: [],
      loungeChannels: [],
      ensureChannel: ensureChannelSpy,
    } as never);
  });

  // All windows remain open with intact frame bars/titles and show the owning-server placeholder with non-pink outline Button.
  assert.equal(useObjectWindowStore.getState().windows.size, 3);
  await waitFor(() => {
    assert.ok(chDom.queryByTestId("object-window-other-server") !== null);
    assert.ok(dmDom.queryByTestId("object-window-other-server") !== null);
  });
  assert.equal(chWin.doc.title, "#general · Server 1");
  assert.equal(dmWin.doc.title, "@Alice · Server 1");
  assert.ok(chDom.getByTestId("chat-window-frame-bar").textContent?.includes("#general"));
  assert.ok(dmDom.getByTestId("chat-window-frame-bar").textContent?.includes("@Alice"));
  assert.ok(chDom.getByTestId("object-window-other-server").textContent?.includes("This conversation is in Server 1"));
  const switchBtn = chDom.getByTestId("object-window-switch-server");
  assert.ok(switchBtn.textContent?.includes("Switch to Server 1"));
  assert.ok(switchBtn.className.includes("border-line-strong"), "EmptyState Switch button uses outline default variant");
  assert.equal(switchBtn.className.includes("bg-attention-400"), false, "EmptyState Switch button must not use pink primary fill");
  assert.equal(ensureChannelSpy.mock.calls.length, 0, "must not fetch owning server channels while on Server 2");

  // Window > Open in Main Window while away still targets Server 1 and preserves /dm/ route kind.
  await act(async () => {
    openObjectWindowInMain(dmWin.name);
  });
  await waitFor(() => {
    assert.equal(screen.getByTestId("where").textContent, "/s/server-1/dm/dm-alice");
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 2);

  // Leaving Server 1 hides the Switch button AND stops openInMain from routing to /s/server-1/....
  await act(async () => {
    useServerStore.setState({ current: SERVER_2, servers: [SERVER_2] } as never);
  });
  assert.ok(chDom.queryByTestId("object-window-switch-server") === null);
  raise.mockClear();
  await act(async () => {
    openObjectWindowInMain(novaWin.name);
  });
  assert.deepEqual(raise.mock.calls, [["main"]]);
  assert.equal(useObjectWindowStore.getState().windows.size, 1);
  assert.equal(screen.getByTestId("where").textContent, "/s/server-1/dm/dm-alice");
  await act(async () => {
    useServerStore.setState({ current: SERVER_2, servers: [SERVER_1, SERVER_2] } as never);
  });

  // Clicking "Switch to Server 1" navigates main window back to /s/server-1 without raising main over the object window.
  raise.mockClear();
  await act(async () => {
    fireEvent.click(chDom.getByTestId("object-window-switch-server"));
  });
  await waitFor(() => {
    assert.equal(screen.getByTestId("where").textContent, "/s/server-1");
  });
  assert.equal(raise.mock.calls.some((args) => args[0] === "main"), false);

  // Switching main store & MainLayout back to Server 1 automatically restores ChatPanel, local Thread, AND local Tasks card.
  await act(async () => {
    rerender(<AppHarness userKey="user-me" layoutServerId="server-1" />);
    useServerStore.setState({
      current: SERVER_1,
      servers: [SERVER_1, SERVER_2],
    } as never);
    useChannelStore.setState({
      channels: [GENERAL_CH],
      dmChannels: [ALICE_DM, NOVA_DM],
      loungeChannels: [NOVA_LOUNGE],
      ensureChannel: ensureChannelSpy,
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
  });

  await waitFor(() => {
    assert.ok(chDom.queryByTestId("object-window-other-server") === null);
    assert.ok(within(chDom.getByTestId("chat-window-main-pane")).queryByText("hello object window") !== null);
    assert.ok(chDom.queryByTestId("chat-window-thread-pane") !== null);
    assert.ok(chDom.queryByText("thread reply inside window") !== null);
    assert.ok(chDom.queryByTestId("channel-tasks-panel") !== null);
  });

  // Switching account (key={user.id} change) closes existing windows; sign-out closes too.
  await act(async () => {
    rerender(<AppHarness userKey="user-2" layoutServerId="server-1" />);
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 0);

  await act(async () => {
    assert.equal(openChatInWindow("ch-1"), true);
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 1);
  await act(async () => {
    rerender(<AppHarness userKey={null} layoutServerId="server-1" />);
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 0);
});

test("server switch keeps Artifact object windows alive with preserved title, version, placeholder + Switch button, and auto-recovery", async () => {
  installDeskMatchMedia();
  const { raise } = installBridge();
  stubWindowOpen();
  setupStores();
  signInReaderForTests("user-me");
  useAuthStore.setState({ accessToken: accessTokenFor("user-me") } as never);
  setServerFeatureFlagForTests("server-1", WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  const unregisterShell = registerArtifactShell();

  try {
  const ARTIFACT_ID = asArtifactId("pt_fake-bundle-report");
  const LAUNCH_PLAN_ID = asArtifactId("pt_fake-launch-plan");
  const baseViewer = await fakeArtifactSource.viewer({ id: ARTIFACT_ID, version: null });
  const v1Viewer = await fakeArtifactSource.viewer({ id: ARTIFACT_ID, version: 1 });
  const launchPlanViewer = await fakeArtifactSource.viewer({ id: LAUNCH_PLAN_ID, version: null });
  assert.equal(baseViewer.status, "ok");
  assert.equal(v1Viewer.status, "ok");
  assert.equal(launchPlanViewer.status, "ok");
  const viewerSpy = vi.fn(fakeArtifactSource.viewer);
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    viewer: viewerSpy,
    backlinks: async () => ({
      documents: { total: 1, items: [launchPlanViewer.data.card] },
      discussions: { total: 0, items: [] },
    }),
  });

  function ArtifactHarness({ layoutServerId }: { layoutServerId: string | null }) {
    return (
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        <Where />
        {layoutServerId ? <ServerLayoutHarness serverId={layoutServerId} /> : null}
        <AppObjectWindows />
      </MemoryRouter>
    );
  }

  const { rerender } = await act(async () =>
    render(<ArtifactHarness layoutServerId="server-1" />, { wrapper: TestIntlProvider }),
  );
  await waitFor(() => {
    assert.ok(useObjectWindowStore.getState().kinds.has(ARTIFACT_OBJECT_WINDOW_KIND));
  }, { timeout: 10_000 });

  await act(async () => {
    assert.equal(openArtifactInWindow({ id: ARTIFACT_ID, version: null }, { enabled: true, source: "all" }), true);
  });
  const artWin = [...useObjectWindowStore.getState().windows.values()][0]!;
  const artDom = within(artWin.doc.body);

  await waitFor(() => {
    assert.equal(artWin.doc.title, baseViewer.data.card.title);
    assert.ok(artDom.getByTestId("artifact-window-frame-bar").textContent?.includes(baseViewer.data.card.title));
  });

  // Pick v1 inside the Artifact window so activeVersion differs from payload target (null).
  await act(async () => {
    fireEvent.click(await artDom.findByTestId("artifact-details-trigger"));
  });
  await act(async () => {
    fireEvent.click(await artDom.findByTestId("artifact-details-versions"));
  });
  const versionList = await artDom.findByTestId("artifact-version-list");
  const v1Row = versionList.querySelector<HTMLElement>('[data-version="1"]');
  assert.ok(v1Row !== null);
  await act(async () => {
    fireEvent.click(v1Row!);
  });
  await waitFor(() => {
    assert.equal(artDom.getByTestId("artifact-version-badge").textContent, "v1");
  });

  // Unmounting MainLayout while current stays Server 1 also marks the Artifact window non-live.
  viewerSpy.mockClear();
  await act(async () => {
    rerender(<ArtifactHarness layoutServerId={null} />);
  });
  await waitFor(() => {
    assert.ok(artDom.queryByTestId("object-window-other-server") !== null);
  });
  assert.equal(viewerSpy.mock.calls.length, 0);

  // Switch main window to Server 2: Artifact window stays open with intact title and non-pink Switch button.
  await act(async () => {
    rerender(<ArtifactHarness layoutServerId="server-2" />);
    useServerStore.setState({ current: SERVER_2, servers: [SERVER_1, SERVER_2] } as never);
  });

  await waitFor(() => {
    assert.ok(artDom.queryByTestId("object-window-other-server") !== null);
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 1);
  assert.equal(artWin.doc.title, baseViewer.data.card.title);
  assert.ok(artDom.getByTestId("artifact-window-frame-bar").textContent?.includes(baseViewer.data.card.title));
  assert.ok(artDom.getByTestId("object-window-other-server").textContent?.includes("This Artifact is in Server 1"));
  const artSwitchBtn = artDom.getByTestId("object-window-switch-server");
  assert.ok(artSwitchBtn.className.includes("border-line-strong"));
  assert.equal(artSwitchBtn.className.includes("bg-attention-400"), false);
  assert.equal(viewerSpy.mock.calls.length, 0, "must not re-fetch Artifact against wrong server");

  await act(async () => {
    fireEvent.click(artSwitchBtn);
  });
  await waitFor(() => {
    assert.equal(screen.getByTestId("where").textContent, "/s/server-1");
  });

  // Switching back preserves cached frame title AND activeVersion (v1) across reload.
  let resolveRecovery!: (value: typeof v1Viewer) => void;
  viewerSpy.mockImplementationOnce(
    () => new Promise<typeof v1Viewer>((resolve) => {
      resolveRecovery = resolve;
    }),
  );
  await act(async () => {
    rerender(<ArtifactHarness layoutServerId="server-1" />);
    useServerStore.setState({ current: SERVER_1, servers: [SERVER_1, SERVER_2] } as never);
  });
  await waitFor(() => {
    assert.ok(artDom.queryByTestId("object-window-other-server") === null);
    assert.ok(artDom.getByTestId("artifact-window-frame-bar").textContent?.includes(baseViewer.data.card.title));
    assert.equal(viewerSpy.mock.calls.length, 1);
  });
  assert.equal(viewerSpy.mock.calls[0]?.[0].version, 1, "recovery must preserve user-picked activeVersion");
  await act(async () => {
    resolveRecovery(v1Viewer);
  });
  await waitFor(() => {
    assert.ok(artDom.queryByTestId("artifact-viewer") !== null);
    assert.equal(artDom.getByTestId("artifact-version-badge").textContent, "v1");
  });

  // Clicking an Artifact backlink inside an Artifact object window opens a second Artifact window, or raises main when objectWindows are unavailable.
  await act(async () => {
    fireEvent.click(await artDom.findByTestId("artifact-backlinks-chip"));
  });
  await act(async () => {
    fireEvent.click(await artDom.findByTestId("artifact-backlinks-document"));
  });
  await waitFor(() => {
    assert.equal(
      [...useObjectWindowStore.getState().windows.values()].some((w) => w.kind === ARTIFACT_OBJECT_WINDOW_KIND && w.key === LAUNCH_PLAN_ID),
      true,
    );
  });
  const launchWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === LAUNCH_PLAN_ID)!;

  (window as unknown as BridgeHost).raftDesktop = { facts: { canOpenNewWindow: false, objectWindows: false }, objectWindows: { raise, setReusable: vi.fn() } };
  raise.mockClear();
  await act(async () => {
    fireEvent.click(await artDom.findByTestId("artifact-backlinks-chip"));
  });
  await act(async () => {
    fireEvent.click(await artDom.findByTestId("artifact-backlinks-document"));
  });
  assert.deepEqual(raise.mock.calls, [["main"]]);
  assert.equal(useArtifactViewerStore.getState().open?.id, LAUNCH_PLAN_ID);
  assert.equal(useArtifactViewerStore.getState().open?.conversationId, null);
  (window as unknown as BridgeHost).raftDesktop = { facts: { canOpenNewWindow: false, objectWindows: true }, objectWindows: { raise, setReusable: vi.fn() } };

  // Switch to Server 2: leaving owning server stops openObjectWindowInMain from routing to /s/server-1/...; member still routes cleanly with version=1.
  await act(async () => {
    rerender(<ArtifactHarness layoutServerId="server-2" />);
    useServerStore.setState({ current: SERVER_2, servers: [SERVER_2] } as never);
  });
  raise.mockClear();
  await act(async () => {
    openObjectWindowInMain(launchWin.name);
  });
  assert.deepEqual(raise.mock.calls, [["main"]]);
  assert.equal(screen.getByTestId("where").textContent, "/s/server-1");
  assert.equal(useObjectWindowStore.getState().windows.size, 1);

  await act(async () => {
    useServerStore.setState({ current: SERVER_2, servers: [SERVER_1, SERVER_2] } as never);
  });
  await act(async () => {
    openObjectWindowInMain(artWin.name);
  });
  await waitFor(() => {
    assert.ok(screen.getByTestId("where").textContent?.includes("version=1"));
  });
  assert.equal(useObjectWindowStore.getState().windows.size, 0);
  } finally {
    unregisterShell();
  }
});

test("Chat object window header Tasks/Files toggles open isolated right-column side cards and DM/Lounge profile button opens profile", async () => {
  installDeskMatchMedia();
  const { raise } = installBridge();
  stubWindowOpen();
  setupStores();

  const sampleTask: Task = {
    id: "task-1",
    taskNumber: 7,
    channelId: "ch-1",
    title: "Window task",
    description: "",
    status: "in_progress",
    claimedByType: null,
    claimedById: null,
    messageId: "msg-1",
    sourceMessageId: "msg-1",
    threadChannelId: null,
    createdByType: "user",
    createdById: "user-alice",
    createdAt: "2026-11-22T12:00:00.000Z",
    updatedAt: "2026-11-22T12:00:00.000Z",
  };
  useTaskStore.setState({
    tasks: [sampleTask],
    tasksByChannelId: { "ch-1": [sampleTask] },
    loadedByChannelId: { "ch-1": true },
  } as never);

  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        <ServerLayoutHarness serverId="server-1" />
        <div className="contents" data-testid="channel-side-slot"><ChannelSideArea /></div>
        <div data-testid="main-pane-host">
          <ChatPanel channel={GENERAL_CH} />
        </div>
        <AppObjectWindows />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });

  await act(async () => {
    assert.equal(openChatInWindow("ch-1"), true);
    assert.equal(openChatInWindow("dm-alice"), true);
    assert.equal(openChatInWindow("dm-nova"), true);
    assert.equal(openChatInWindow("lounge-nova"), true);
  });

  const chWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "ch-1")!;
  const aliceWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "dm-alice")!;
  const novaDmWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "dm-nova")!;
  const novaLoungeWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "lounge-nova")!;

  const chDom = within(chWin.doc.body);
  await waitFor(() => {
    assert.ok(chDom.queryByTestId("channel-tasks-toggle") !== null);
    assert.ok(chDom.queryByTestId("channel-files-toggle") !== null);
  });
  // Regular channels do not show DM/Lounge profile button in window header.
  assert.ok(chDom.queryByTestId("chat-window-open-profile") === null);

  // Toggle Tasks ON inside Chat object window: renders locally without touching main ChannelSideArea.
  await act(async () => {
    fireEvent.click(chDom.getByTestId("channel-tasks-toggle"));
  });
  const rightCol = await chDom.findByTestId("chat-window-right-column");
  await within(rightCol).findByTestId("channel-tasks-panel");
  assert.equal(useChannelSideCardStore.getState().open.tasks, false, "must not mutate main store");
  assert.ok(screen.getByTestId("channel-side-slot").querySelector('[data-testid="channel-tasks-panel"]') === null);
  assert.ok(chDom.queryByTestId("channel-tasks-panel-expand") === null, "side cards in object window omit main Expand");

  // `+` on object window's Tasks card turns on As Task in the object window's own composer, not main's.
  const mainPane = screen.getByTestId("main-pane-host");
  await act(async () => {
    fireEvent.click(await chDom.findByTestId("channel-tasks-panel-new"));
  });
  assert.equal(chDom.getByTestId("composer-as-task-toggle").getAttribute("aria-checked"), "true");
  assert.equal(within(mainPane).getByTestId("composer-as-task-toggle").getAttribute("aria-checked"), "false");
  assert.ok(chWin.doc.activeElement === chDom.getByTestId("composer-textarea"));

  // Clicking a task row in Chat object window raises the main window to show it.
  raise.mockClear();
  await act(async () => {
    fireEvent.click(await within(rightCol).findByText("Window task"));
  });
  assert.deepEqual(raise.mock.calls, [["main"]]);

  // Switching Tasks filter inside Chat object window must NOT mutate main window's taskFilter.
  await act(async () => {
    fireEvent.click(await within(rightCol).findByTestId("channel-tasks-filter-mine"));
  });
  assert.equal(useChannelSideCardStore.getState().taskFilter, "all");

  // Toggle Files ON alongside Tasks: prepare one attachment file + one conversation Artifact row.
  setServerFeatureFlagForTests("server-1", WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  const unregisterShell = registerArtifactShell();
  try {
  const ARTIFACT_ROW_ID = asArtifactId("pt_fake-bundle-report");
  const sampleArtifactRes = await fakeArtifactSource.viewer({ id: ARTIFACT_ROW_ID, version: null });
  assert.equal(sampleArtifactRes.status, "ok");
  setArtifactSourceForTests({
    ...fakeArtifactSource,
    conversationArtifacts: async () => ({
      rows: [{ card: sampleArtifactRes.data.card, addedAt: "2026-11-22T12:00:00.000Z" }],
      nextCursor: null,
    }),
  });
  const baseGetForFiles = api.get;
  Object.assign(api, {
    get: async (url: string, config?: unknown) => {
      if (url === "/channels/ch-1/files") {
        return {
          data: {
            files: [{
              id: "file-img-1",
              messageId: "msg-1",
              channelId: "ch-1",
              filename: "diagram.png",
              mimeType: "image/png",
              sizeBytes: 1200,
              width: 100,
              height: 100,
              thumbnailUrl: "https://example.test/thumb.png",
              createdAt: "2026-11-22T12:00:00.000Z",
              uploader: { type: "user", id: "user-alice", name: "alice", displayName: "Alice" },
              source: { type: "channel", channelId: "ch-1", parentMessageId: null, parentMessageShortId: null },
            }],
            nextCursor: null,
          },
          headers: {},
        };
      }
      return (baseGetForFiles as (u: string, c?: unknown) => Promise<unknown>)(url, config);
    },
  });

  await act(async () => {
    fireEvent.click(chDom.getByTestId("channel-files-toggle"));
  });
  await within(rightCol).findByTestId("channel-files-card");
  assert.equal(useChannelSideCardStore.getState().open.files, false);

  // Clicking an image in Files card raises main window and opens lightbox.
  raise.mockClear();
  await act(async () => {
    fireEvent.click(await within(rightCol).findByText("diagram.png"));
  });
  assert.deepEqual(raise.mock.calls, [["main"]]);
  assert.equal(useImageLightboxStore.getState().isOpen, true);

  // Clicking an Artifact row in Files card opens an Artifact object window, or raises main when objectWindows are unavailable.
  await act(async () => {
    fireEvent.click(await within(rightCol).findByTestId("conversation-artifact-row"));
  });
  await waitFor(() => {
    assert.equal(
      [...useObjectWindowStore.getState().windows.values()].some((w) => w.kind === ARTIFACT_OBJECT_WINDOW_KIND && w.key === ARTIFACT_ROW_ID),
      true,
    );
  });
  (window as unknown as BridgeHost).raftDesktop = { facts: { canOpenNewWindow: false, objectWindows: false }, objectWindows: { raise, setReusable: vi.fn() } };
  raise.mockClear();
  await act(async () => {
    fireEvent.click(within(rightCol).getByTestId("conversation-artifact-row"));
  });
  assert.deepEqual(raise.mock.calls, [["main"]]);
  assert.equal(useArtifactViewerStore.getState().open?.id, ARTIFACT_ROW_ID);
  assert.equal(useArtifactViewerStore.getState().open?.conversationId, null);
  (window as unknown as BridgeHost).raftDesktop = { facts: { canOpenNewWindow: false, objectWindows: true }, objectWindows: { raise, setReusable: vi.fn() } };
  } finally {
    unregisterShell();
  }

  const collapseTasks = await within(rightCol).findByTestId("channel-tasks-panel-collapse");
  await act(async () => {
    fireEvent.click(collapseTasks);
  });
  assert.equal(within(rightCol).getByTestId("channel-tasks-panel").getAttribute("data-collapsed"), "true");
  assert.equal(within(rightCol).getByTestId("channel-files-card").getAttribute("data-collapsed"), "false");

  // Close both cards: right column disappears.
  await act(async () => {
    fireEvent.click(chDom.getByTestId("channel-tasks-panel-close"));
    fireEvent.click(chDom.getByTestId("channel-files-card-close"));
  });
  await waitFor(() => {
    assert.ok(chDom.queryByTestId("chat-window-right-column") === null);
  });

  // Human DM, Agent DM, and Agent Lounge window headers each have a way to the profile that raises main and opens it.
  for (const [win, expectedKind, expectedId] of [
    [aliceWin, "human", "user-alice"],
    [novaDmWin, "agent", "agent-nova"],
    [novaLoungeWin, "agent", "agent-nova"],
  ] as const) {
    const dom = within(win.doc.body);
    raise.mockClear();
    useProfileStore.setState(useProfileStore.getInitialState(), true);
    if (expectedKind === "agent") {
      // An agent's head has one way to the profile: the avatar's menu. The window's own Profile button stands down.
      assert.ok(dom.queryByTestId("chat-window-open-profile") === null);
      await act(async () => {
        fireEvent.click(await dom.findByTestId("agent-conversation-menu-trigger"));
      });
      await act(async () => {
        fireEvent.click(await dom.findByTestId("agent-conversation-menu-profile"));
      });
    } else {
      const profileBtn = await dom.findByTestId("chat-window-open-profile");
      await act(async () => {
        fireEvent.click(profileBtn);
      });
    }
    assert.deepEqual(raise.mock.calls, [["main"]]);
    const profileState = useProfileStore.getState();
    assert.deepEqual(
      { profileType: profileState.profileType, profileId: profileState.profileId, openSource: profileState.openSource },
      { profileType: expectedKind, profileId: expectedId, openSource: "channel" },
    );
  }
});

test("narrow Chat object window folds Tasks, Files, and Profile into header overflow menu", async () => {
  installDeskMatchMedia();
  const { raise } = installBridge();
  stubWindowOpen(170);
  setupStores();

  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        <ServerLayoutHarness serverId="server-1" />
        <div className="contents" data-testid="channel-side-slot"><ChannelSideArea /></div>
        <AppObjectWindows />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });

  await act(async () => {
    assert.equal(openChatInWindow("ch-1"), true);
    assert.equal(openChatInWindow("dm-alice"), true);
  });
  const chWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "ch-1")!;
  const dmWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.key === "dm-alice")!;
  const chDom = within(chWin.doc.body);
  const dmDom = within(dmWin.doc.body);

  await waitFor(() => {
    assert.ok(chDom.queryByTestId("channel-header-overflow-trigger") !== null);
    assert.ok(dmDom.queryByTestId("channel-header-overflow-trigger") !== null);
  });
  assert.ok(chDom.queryByTestId("channel-tasks-toggle") === null);
  assert.ok(chDom.queryByTestId("channel-files-toggle") === null);
  assert.ok(dmDom.queryByTestId("chat-window-open-profile") === null);

  await act(async () => {
    fireEvent.click(chDom.getByTestId("channel-header-overflow-trigger"));
  });
  await act(async () => {
    fireEvent.click(await chDom.findByTestId("channel-header-overflow-tasks"));
  });
  const rightCol = await chDom.findByTestId("chat-window-right-column");
  await within(rightCol).findByTestId("channel-tasks-panel");
  assert.equal(useChannelSideCardStore.getState().open.tasks, false);

  await act(async () => {
    fireEvent.click(chDom.getByTestId("channel-header-overflow-trigger"));
  });
  await act(async () => {
    fireEvent.click(await chDom.findByTestId("channel-header-overflow-files"));
  });
  await within(rightCol).findByTestId("channel-files-card");
  assert.equal(useChannelSideCardStore.getState().open.files, false);

  raise.mockClear();
  useProfileStore.setState(useProfileStore.getInitialState(), true);
  await act(async () => {
    fireEvent.click(dmDom.getByTestId("channel-header-overflow-trigger"));
  });
  await act(async () => {
    fireEvent.click(await dmDom.findByTestId("channel-header-overflow-profile"));
  });
  assert.deepEqual(raise.mock.calls, [["main"]]);
  assert.equal(useProfileStore.getState().profileType, "human");
  assert.equal(useProfileStore.getState().profileId, "user-alice");
});

test("requestComposerTaskMode strictly scopes to ownerDocument and falls back to New task dialog when window lacks a matching composer", async () => {
  installDeskMatchMedia();
  installBridge();
  stubWindowOpen();
  setupStores();

  const unregister = registerObjectWindowKind("test-tasks-only", () => (
    <ChannelTasksPanel channelId="ch-1" onClose={() => {}} />
  ));
  try {
    await act(async () => {
      render(
        <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
          <ServerLayoutHarness serverId="server-1" />
          <div data-testid="main-pane-host">
            <ChatPanel channel={GENERAL_CH} />
          </div>
          <AppObjectWindows />
        </MemoryRouter>,
        { wrapper: TestIntlProvider },
      );
    });

    const mainPane = screen.getByTestId("main-pane-host");
    await within(mainPane).findByTestId("composer-as-task-toggle");

    await act(async () => {
      assert.equal(openObjectWindow("test-tasks-only", {}), true);
    });
    const tasksWin = [...useObjectWindowStore.getState().windows.values()].find((w) => w.kind === "test-tasks-only")!;
    const tasksDom = within(tasksWin.doc.body);

    assert.equal(requestComposerTaskMode("ch-1", tasksWin.doc), false);
    assert.equal(within(mainPane).getByTestId("composer-as-task-toggle").getAttribute("aria-checked"), "false");

    await act(async () => {
      fireEvent.click(await tasksDom.findByTestId("channel-tasks-panel-new"));
    });
    assert.equal(within(mainPane).getByTestId("composer-as-task-toggle").getAttribute("aria-checked"), "false");
    assert.ok(document.activeElement !== within(mainPane).getByTestId("composer-textarea"));
    await tasksDom.findByTestId("create-task-message");
  } finally {
    unregister();
  }
});
