// DOM nodes never go to node:assert as values (lint: raft-test/no-dom-node-in-assert).
// One Esc closes one thing. A right-click on a reply in the thread panel opens the message's menu and leaves the
// focus on the thread's list (the press focused it; the menu takes none), so the Esc that closes the menu is typed in
// the panel. The panel's own Esc listener (useThreadSelectionActions) was on the window in the capture phase, outside
// the shortcut registry, and closed the thread in a microtask, which a browser runs as soon as that listener returns:
// before the menu's layer on the registry heard the key. One Esc closed the menu and the thread under it; with the
// channel's select mode on, one Esc closed the thread and left select mode. The thread panel is now a layer on the
// registry, which gives each Esc to the innermost open layer only.
import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { createPortal } from "react-dom";
import { MemoryRouter } from "react-router-dom";
import { PortalContainerProvider } from "@botiverse/raft-ui";
import { afterEach, test, vi } from "vitest";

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
const { AuthenticatedThreadPanel } = await import("../src/features/thread/AuthenticatedThreadPanel");
const { attachShortcutDocument, pushShortcutLayer } = await import("../src/features/shortcuts/dispatcher");
const { useShortcutLayer } = await import("../src/features/shortcuts/useShortcutLayer");
const { useSelectionStore } = await import("../src/store/selectionStore");
const { useAuthStore } = await import("../src/store/authStore");
import type { User } from "../src/store/authStore";
const { useChannelStore } = await import("../src/store/channelStore");
import type { Channel } from "../src/store/channelStore";
const { DEFAULT_SIDEBAR_ORDER } = await import("../src/store/events/serverEvents");
const { useMessageStore } = await import("../src/store/messageStore");
import type { Message } from "../src/store/messageStore";
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { useThreadStore } = await import("../src/store/threadStore");
const { useThreadSelectionActions } = await import("../src/features/thread/useThreadSelectionActions");
const { OwnerDocumentContext } = await import("../src/utils/ownerDocument");
import type { OwnerWindow } from "../src/utils/ownerDocument";
const { TestIntlProvider } = await import("./helpers/intl");

const MENU = "Message context menu";
const REPLY = "the reply to right-click";
const originalApi = { get: api.get, post: api.post, put: api.put, patch: api.patch, delete: api.delete };

const SERVER = {
  id: "server-1",
  name: "Server 1",
  slug: "server-1",
  ownerId: "user-me",
  role: "member" as const,
  plan: "free" as const,
  hideHumansFromMembers: false,
  createdAt: "2026-11-22T00:00:00.000Z",
};
const GENERAL = {
  id: "ch-1",
  serverId: "server-1",
  name: "general",
  description: null,
  type: "channel",
  joined: true,
  activityMuteSupported: false,
  createdAt: "2026-11-22T00:00:00.000Z",
} as unknown as Channel;

function makeMessage(overrides: Partial<Message>): Message {
  return {
    id: "msg-1",
    channelId: "ch-1",
    seq: 1,
    content: "the thread's first message",
    senderType: "user",
    senderId: "user-alice",
    senderName: "Alice",
    messageType: "chat",
    createdAt: "2026-11-22T12:00:00.000Z",
    reactions: [],
    ...overrides,
  } as Message;
}

const PARENT = makeMessage({});
const REPLIES = [makeMessage({ id: "reply-1", channelId: "thread-1", content: REPLY, createdAt: "2026-11-22T12:05:00.000Z" })];

let iframe: HTMLIFrameElement | null = null;
const closers: (() => void)[] = [];

function setupStores() {
  Object.assign(api, {
    get: async (url: string) => {
      if (url.startsWith("/messages/channel/thread-1")) return { data: { messages: REPLIES, historyLimited: false }, headers: {} };
      if (url.startsWith("/messages/channel/")) return { data: { messages: [PARENT], historyLimited: false }, headers: {} };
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
  useAuthStore.setState({
    user: { id: "user-me", name: "me", displayName: "Me" } as User,
    accessToken: "token",
    refreshToken: "refresh",
    initialized: true,
    loading: false,
  });
  useServerStore.setState({ current: SERVER, servers: [SERVER], members: [], sidebarOrder: { ...DEFAULT_SIDEBAR_ORDER } } as never);
  useChannelStore.setState({ channels: [GENERAL], dmChannels: [], loungeChannels: [], channelActivity: {}, loading: false, dmsLoading: false } as never);
  useMessageStore.setState({
    currentUserId: "user-me",
    currentChannelId: "ch-1",
    isNearBottom: true,
    unreadCounts: {},
    channelMessages: { "ch-1": [PARENT] },
  });
  useThreadStore.setState({
    openParentChannelId: "ch-1",
    openParentMessageId: "msg-1",
    openThreadChannelId: "thread-1",
    summaries: {
      "msg-1": {
        threadChannelId: "thread-1",
        replyCount: 1,
        lastReplyAt: "2026-11-22T12:05:00.000Z",
        participantIds: ["user-alice"],
        unreadCount: 0,
        firstUnreadMessageId: null,
      },
    },
    replyScopes: {},
  } as never);
}

afterEach(() => {
  cleanup();
  for (const close of closers.splice(0)) close();
  iframe?.remove();
  iframe = null;
  vi.unstubAllGlobals();
  Object.assign(api, originalApi);
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [] } as never);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  useSelectionStore.getState().exit();
  useServerStore.setState({ current: null, servers: [], members: [], sidebarOrder: DEFAULT_SIDEBAR_ORDER } as never);
});

/**
 * A key as a browser sends it. A browser runs the microtasks a listener queued as soon as that listener returns
 * (nothing of the page is running between two listeners); a key sent from a script, as fireEvent's is, keeps them
 * until every listener has run. The thread's Esc closes its panel in a microtask queued in the window's capture
 * phase, so the two orders differ, and the script's hides the bug: by then the menu's layer has taken the key. Here
 * what the listeners queue runs at the key's next stop, the document's capture phase.
 */
async function pressLikeABrowser(target: Element, key: string) {
  const queued: (() => void)[] = [];
  const runQueued = () => {
    for (const task of queued.splice(0)) task();
  };
  const realQueueMicrotask = globalThis.queueMicrotask;
  const doc = target.ownerDocument;
  doc.addEventListener("keydown", runQueued, true);
  // Only while the key is on its way: React's own act() queues microtasks too.
  vi.stubGlobal("queueMicrotask", (task: () => void) => {
    queued.push(task);
    // Never later than it would have run.
    realQueueMicrotask(runQueued);
  });
  try {
    fireEvent.keyDown(target, { key });
  } finally {
    vi.unstubAllGlobals();
    doc.removeEventListener("keydown", runQueued, true);
  }
  await act(async () => {
    await Promise.resolve();
  });
}

/**
 * What a right-click does to a reply: the press focuses the nearest element that takes the focus (the thread's
 * list, inside the panel), then the menu opens and takes none. Returns that focused element.
 */
function rightClick(reply: HTMLElement): HTMLElement {
  const focused = reply.closest<HTMLElement>("[tabindex]");
  assert.ok(focused !== null, "the reply is inside something a press focuses");
  focused.focus();
  assert.ok(focused.ownerDocument.activeElement === focused, "the press left the focus there");
  fireEvent.contextMenu(reply, { clientX: 40, clientY: 20 });
  assert.ok(focused.ownerDocument.activeElement === focused, "the menu took no focus");
  return focused;
}

test("Esc with a reply's menu open in the thread panel closes the menu; the next Esc closes the thread", async () => {
  setupStores();
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        <AuthenticatedThreadPanel presentation="side" />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });
  const reply = await screen.findByText(REPLY);
  const panel = reply.closest<HTMLElement>("[data-shortcut-scope='thread']");
  assert.ok(panel !== null, "the reply is in the thread panel");
  const menuOpen = () => screen.queryByRole("menu", { name: MENU }) !== null;

  const focused = rightClick(reply);
  assert.equal(panel.contains(focused), true, "the focus is in the thread panel");
  assert.equal(menuOpen(), true, "the reply's menu opened");

  await pressLikeABrowser(focused, "Escape");
  assert.equal(menuOpen(), false, "the first Esc closed the menu");
  assert.equal(useThreadStore.getState().openParentMessageId, "msg-1", "and left the thread open");
  assert.equal(screen.queryByText(REPLY) !== null, true, "its replies still on screen");

  const stillFocused = document.activeElement;
  assert.ok(stillFocused !== null && panel.contains(stillFocused), "the focus stayed in the panel");
  await pressLikeABrowser(stillFocused, "Escape");
  assert.equal(useThreadStore.getState().openParentMessageId, null, "the second Esc closed the thread");
  await waitFor(() => assert.equal(screen.queryByText(REPLY) === null, true));
});

test("Esc on the emoji picker a reply's menu opened with the mouse closes the picker; the next Esc closes the thread", async () => {
  setupStores();
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        <AuthenticatedThreadPanel presentation="side" />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });
  const reply = await screen.findByText(REPLY);
  const panel = reply.closest<HTMLElement>("[data-shortcut-scope='thread']");
  assert.ok(panel !== null, "the reply is in the thread panel");
  const row = reply.closest<HTMLElement>("[data-message-item]");
  assert.ok(row !== null, "the reply's row");
  const pickerOpen = () => screen.queryByRole("dialog", { name: "Add reaction" }) !== null;

  rightClick(reply);
  // A mouse click on Add reaction, at the end of the menu's quick reactions: the press focuses the button, and the
  // click carries a click count (`detail`; 0 is Enter or Space).
  const addReaction = screen.getByRole("menuitem", { name: "Add reaction" });
  addReaction.focus();
  fireEvent.click(addReaction, { detail: 1 });
  assert.equal(pickerOpen(), true, "the picker opened in the menu's place");
  // The picker's search field takes the focus as it loads, out of the panel (the picker is drawn on <body>).
  const search = await screen.findByPlaceholderText("Search emoji", {}, { timeout: 15000 });
  await waitFor(() => assert.ok(document.activeElement === search, "the picker's search field took the focus"));
  assert.equal(panel.contains(search), false, "the focus is out of the panel");

  await pressLikeABrowser(search, "Escape");
  assert.equal(pickerOpen(), false, "the first Esc closed the picker");
  assert.equal(useThreadStore.getState().openParentMessageId, "msg-1", "and left the thread open");
  assert.ok(document.activeElement === row, "the focus is back in the panel, on the reply the picker was opened for");

  await pressLikeABrowser(row, "Escape");
  assert.equal(useThreadStore.getState().openParentMessageId, null, "the second Esc closed the thread");
  await waitFor(() => assert.equal(screen.queryByText(REPLY) === null, true));
});

test("a menu open in another window does not hold the thread's Esc in this one", async () => {
  setupStores();
  iframe = document.createElement("iframe");
  document.body.append(iframe);
  const other = iframe.contentDocument!;
  let otherMenuEscapes = 0;
  closers.push(pushShortcutLayer("menu", { doc: other, ignoreDefaultPrevented: true, onEscape: () => () => { otherMenuEscapes += 1; } }));
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        <AuthenticatedThreadPanel presentation="side" />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });
  const reply = await screen.findByText(REPLY);
  const focused = reply.closest<HTMLElement>("[tabindex]");
  assert.ok(focused !== null);
  focused.focus();

  await pressLikeABrowser(focused, "Escape");
  assert.equal(useThreadStore.getState().openParentMessageId, null, "one Esc closed the thread");
  assert.equal(otherMenuEscapes, 0, "the other window's menu heard nothing");
});

test("in an object window too: the menu first, then that window's thread", async () => {
  setupStores();
  // The Chat window's own thread: its identity and close are the window's, not the main window's store.
  useThreadStore.setState({ openParentChannelId: null, openParentMessageId: null, openThreadChannelId: null });
  iframe = document.createElement("iframe");
  document.body.append(iframe);
  const own = { doc: iframe.contentDocument!, win: iframe.contentWindow as OwnerWindow };
  assert.ok(own.win !== (window as unknown), "a second window");
  // jsdom scrolls nothing; domSetup gives the main window these, and this window is another realm.
  own.win.Element.prototype.scrollIntoView = () => {};
  own.win.Element.prototype.scrollTo = () => {};
  own.win.Element.prototype.scrollBy = () => {};
  const root = own.doc.createElement("div");
  own.doc.body.append(root);
  closers.push(attachShortcutDocument(own.doc));
  // A menu open in the main window is not this window's.
  let mainMenuEscapes = 0;
  closers.push(pushShortcutLayer("menu", { doc: document, ignoreDefaultPrevented: true, onEscape: () => () => { mainMenuEscapes += 1; } }));
  let closes = 0;
  const onClose = () => { closes += 1; };
  const identity = { parentMessageId: "msg-1", parentChannelId: "ch-1", threadChannelId: "thread-1" };
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        {createPortal(
          <OwnerDocumentContext value={own}>
            <PortalContainerProvider container={own.doc.body}>
              <AuthenticatedThreadPanel presentation="side" edge="inset" threadIdentity={identity} onClose={onClose} />
            </PortalContainerProvider>
          </OwnerDocumentContext>,
          root,
        )}
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });
  const page = within(own.doc.body);
  const reply = await page.findByText(REPLY);
  const menuOpen = () => page.queryByRole("menu", { name: MENU }) !== null;

  const focused = rightClick(reply);
  assert.equal(menuOpen(), true, "the reply's menu opened in that window");

  await pressLikeABrowser(focused, "Escape");
  assert.equal(menuOpen(), false, "the first Esc closed the menu");
  assert.equal(closes, 0, "and left that window's thread open");

  const stillFocused = own.doc.activeElement;
  assert.ok(stillFocused !== null && stillFocused !== own.doc.body, "the focus stayed in the panel");
  await pressLikeABrowser(stillFocused, "Escape");
  assert.equal(closes, 1, "the second Esc closed the thread, the main window's menu notwithstanding");
  assert.equal(mainMenuEscapes, 0, "which heard neither");
});

const exitSelection = () => {
  useSelectionStore.getState().exit();
};

/** The channel's select mode as ChatPanel holds it: a bubble-phase "selection" layer that takes Esc even prevented. */
function ChannelSelectMode() {
  const active = useSelectionStore((state) => state.isActive && state.channelId === "ch-1" && state.threadRootId === null);
  useShortcutLayer("selection", active, { ignoreDefaultPrevented: true, onEscape: exitSelection });
  return null;
}

async function renderThread() {
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
        <AuthenticatedThreadPanel presentation="side" />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });
  const reply = await screen.findByText(REPLY);
  const focused = reply.closest<HTMLElement>("[tabindex]");
  assert.ok(focused !== null, "the reply is inside something a press focuses");
  focused.focus();
  return focused;
}

test("select mode turned on with a side thread open: Esc in the thread leaves select mode; the next closes the thread", async () => {
  setupStores();
  render(<ChannelSelectMode />);
  const focused = await renderThread();
  act(() => useSelectionStore.getState().enter("ch-1", ["msg-1"]));
  assert.equal(useSelectionStore.getState().isActive, true, "select mode is on");

  await pressLikeABrowser(focused, "Escape");
  assert.equal(useSelectionStore.getState().isActive, false, "the first Esc left select mode");
  assert.equal(useThreadStore.getState().openParentMessageId, "msg-1", "and left the thread open");

  assert.ok(focused.isConnected && document.activeElement === focused, "the focus stayed in the thread");
  await pressLikeABrowser(focused, "Escape");
  assert.equal(useThreadStore.getState().openParentMessageId, null, "the second Esc closed the thread");
});

test("a thread opened in select mode: Esc in the thread closes the thread and keeps select mode", async () => {
  setupStores();
  useSelectionStore.getState().enter("ch-1", ["msg-1"]);
  render(<ChannelSelectMode />);
  const focused = await renderThread();

  await pressLikeABrowser(focused, "Escape");
  assert.equal(useThreadStore.getState().openParentMessageId, null, "the Esc closed the thread");
  assert.equal(useSelectionStore.getState().isActive, true, "and kept select mode");
});

test("a menu open over the thread that declines Esc (an unpinned hover card) does not hold the thread's", async () => {
  setupStores();
  const focused = await renderThread();
  let declined = 0;
  closers.push(pushShortcutLayer("menu", { ignoreDefaultPrevented: true, onEscape: () => () => { declined += 1; return false; } }));

  await pressLikeABrowser(focused, "Escape");
  assert.equal(declined, 1, "the hover card was asked first");
  assert.equal(useThreadStore.getState().openParentMessageId, null, "and the same Esc closed the thread");
});

// A task v2 conversation (ThreadPanel with no root message): Select Message on
// one of its rows enters a channel-mode select on the conversation's channel
// (MessageItem handleSelectShare). The panel owns that selection, so its footer
// shows the select-mode toolbar, and closing the panel ends it (#triage:#766).
const TASK_CHANNEL = "task-conv-1";

function mountTaskConversation() {
  return renderHook(() => useThreadSelectionActions({
    parentMessageId: null,
    parentChannelId: "task-host-channel",
    threadChannelId: TASK_CHANNEL,
    messages: [],
    parentChannel: null,
    serverSlug: "acme",
    formatMessage: (({ id }: { id: string }) => id) as never,
    closeThread: () => {},
    onClose: undefined,
  }), { wrapper: TestIntlProvider });
}

test("a task conversation owns the select its rows enter on its channel: the toolbar shows there", () => {
  const view = mountTaskConversation();
  assert.equal(view.result.current.threadSelectScopedHere, false);
  act(() => { useSelectionStore.getState().enter(TASK_CHANNEL, ["m1"]); });
  assert.equal(view.result.current.threadSelectScopedHere, true);
  assert.equal(view.result.current.selectModeChannelId, TASK_CHANNEL);
  act(() => { useSelectionStore.getState().enter("some-channel", ["x1"]); });
  assert.equal(view.result.current.threadSelectScopedHere, false, "another channel's select is not its");
  act(() => { useSelectionStore.getState().enterThread(TASK_CHANNEL, "root-1", "c-1", ["m1"]); });
  assert.equal(view.result.current.threadSelectScopedHere, false, "nor a thread-mode select");
  act(() => { useSelectionStore.getState().exit(); });
});

test("closing the task conversation ends its select", () => {
  const view = mountTaskConversation();
  act(() => { useSelectionStore.getState().enter(TASK_CHANNEL, ["m1"]); });
  view.unmount();
  assert.equal(useSelectionStore.getState().isActive, false);
});

// #customer-support:#276: the first reply in a thread nobody has replied to creates the thread's channel, then
// sends. When that send fails, its row is in the new channel's bucket: the panel must show it, Not sent, with
// Retry, rather than nothing (the panel was still on the pending thread). Retry that lands counts the reply.
test("a failed first reply in a new thread shows in the panel as Not sent; Retry sends it there", async () => {
  setupStores();
  const { __resetFailedSendsForTest } = await import("../src/features/composer/failedSendRetry");
  const realConsoleError = console.error;
  console.error = () => {};
  const sends: Array<{ channelId: string; content: string; randomId?: string }> = [];
  let sendAnswers: Array<"fail" | "ok"> = ["fail", "ok"];
  Object.assign(api, {
    get: async (url: string) => {
      if (url.startsWith("/messages/channel/")) return { data: { messages: url.includes("thread-new") ? [] : [PARENT], historyLimited: false }, headers: {} };
      if (url.includes("/members")) return { data: { agents: [], humans: [], externalMembers: [] }, headers: {} };
      return { data: {}, headers: {} };
    },
    post: async (url: string, body: { channelId: string; content: string; randomId?: string }) => {
      if (url === "/channels/ch-1/threads") return { data: { threadChannelId: "thread-new" }, headers: {} };
      if (url !== "/v2/messages") return { data: {}, headers: {} };
      sends.push(body);
      if (sendAnswers.shift() === "fail") throw Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" });
      const message = makeMessage({ id: "reply-sent", seq: 7, channelId: body.channelId, content: body.content, randomId: body.randomId, senderId: "user-me", senderName: "me" });
      return { data: { message, pendingMentionActions: [], unresolvedMentionHandles: [] }, headers: {} };
    },
  });
  useThreadStore.setState({ openThreadChannelId: null, summaries: {} } as never);
  try {
    await act(async () => {
      render(
        <MemoryRouter initialEntries={["/s/server-1/channel/ch-1"]}>
          <AuthenticatedThreadPanel presentation="side" />
        </MemoryRouter>,
        { wrapper: TestIntlProvider },
      );
    });
    const textarea = await screen.findByPlaceholderText("Message thread") as HTMLTextAreaElement;
    const panel = textarea.closest<HTMLElement>("[data-shortcut-scope='thread']");
    assert.ok(panel !== null, "the composer is in the thread panel");
    fireEvent.change(textarea, { target: { value: "first reply, lost" } });
    await act(async () => {
      textarea.closest("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });

    await waitFor(() => assert.equal(within(panel).queryAllByText("Not sent").length, 1, "the panel shows the failed reply"));
    assert.equal(within(panel).queryAllByText("first reply, lost").length, 1);
    assert.equal(useThreadStore.getState().openThreadChannelId, "thread-new", "the panel is on the thread it created");
    assert.equal(useThreadStore.getState().summaries["msg-1"]?.replyCount, 0, "a failed reply is not counted");

    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "Retry" }));
    });
    await waitFor(() => assert.equal(within(panel).queryAllByText("Not sent").length, 0));
    assert.equal(sends.length, 2);
    assert.equal(sends[1]!.channelId, "thread-new");
    assert.equal(sends[1]!.randomId, sends[0]!.randomId, "Retry reuses the send's idempotency key");
    assert.equal(within(panel).queryAllByText("first reply, lost").length, 1, "one row: the sent reply");
    assert.equal(useThreadStore.getState().summaries["msg-1"]?.replyCount, 1, "Retry that landed counts the reply");
  } finally {
    sendAnswers = [];
    console.error = realConsoleError;
    __resetFailedSendsForTest();
  }
});
