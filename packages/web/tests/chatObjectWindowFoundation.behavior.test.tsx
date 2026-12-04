/**
 * Foundation checks for Chat object windows (#proj-workspace:#377 PR 1):
 * - Non-clobbering companion channel loads (`takeCurrent: false`)
 * - Foreground vs background auto-read isolation + focus catch-up per ownerDocument
 * - Thread panel read-saved & visibleConversations focus gating in object windows
 * - Independent thread channel resolution/creation without mutating `openParent*`
 * - Shared `ObjectWindowFrameBar` + `ArtifactWindowFrameBar` delegation
 */
import "./helpers/domSetup";
import assert from "node:assert/strict";
import { useState } from "react";
import type { IntlShape } from "react-intl";
import { JSDOM } from "jsdom";
import { act, cleanup, render } from "@testing-library/react";

vi.mock("../src/api/socket", () => {
  const socket = { on: () => socket, off: () => socket, emit: () => socket, connected: false };
  return { getSocket: () => socket };
});

const { default: api } = await import("../src/api/client");
import type { Message } from "../src/store/messageStore";
const {
  attachAutoReadDocument,
  forgetExplicitAutoReadUserActivity,
  markCurrentBrowserTabActiveForAutoRead,
  releaseCurrentBrowserTabForAutoRead,
  rememberExplicitAutoReadUserActivity,
} = await import("../src/store/autoReadActivity");
const { claimChatReadOwner } = await import("../src/store/chatReadOwner");
const { registerOpenThreadPanel, isOpenThreadReadSaved } = await import("../src/store/openThreadReadSaved");
const { isConversationShownRead, threadConversationsOnScreen } = await import("../src/store/visibleConversations");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { currentMessageWindowRequestGeneration, useMessageStore } = await import("../src/store/messageStore");
const { registerChannelReadListener } = await import("../src/store/readStateSync");
const { forgetSkippedSeenRead } = await import("../src/store/seenReadCatchUp");
const { useThreadStore } = await import("../src/store/threadStore");
const { ObjectWindowFrameBar } = await import("../src/features/objectWindows/ObjectWindowFrameBar");
const { ArtifactWindowFrameBar } = await import("../src/apps/artifacts/ArtifactWindowFrameBar");
const { CHAT_OBJECT_WINDOW_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { ObjectWindowContext } = await import("../src/features/objectWindows/objectWindowContext");
const { useChatObjectWindowEnabled } = await import("../src/features/objectWindows/chatObjectWindowFlag");
const { useThreadTimeline } = await import("../src/features/thread/useThreadTimeline");
const { OwnerDocumentContext } = await import("../src/utils/ownerDocument");

type ChildWindow = Window & typeof globalThis;

const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);
const originalMainHasFocus = document.hasFocus.bind(document);
const cleanups: Array<() => void> = [];
const windows: ChildWindow[] = [];

function createCompanionWindow(focused = false): { win: ChildWindow; doc: Document } {
  const win = new JSDOM("<!doctype html><html><body><div></div></body></html>", {
    pretendToBeVisual: true,
  }).window as unknown as ChildWindow;
  const doc = win.document;
  doc.hasFocus = () => focused;
  Object.defineProperty(doc, "visibilityState", { value: "visible", configurable: true });
  windows.push(win);
  return { win, doc };
}

function makeMessage(overrides: Partial<import("../src/store/messageStore").Message> = {}) {
  return {
    id: "msg-1",
    channelId: "ch-main",
    seq: 1,
    content: "hello",
    senderType: "user" as const,
    senderId: "user-other",
    senderName: "other",
    messageType: "chat" as const,
    createdAt: "2026-11-22T12:00:00.000Z",
    reactions: [],
    ...overrides,
  };
}

function resetStores() {
  triggerServerReset();
  useServerStore.setState({
    current: { id: "server-1", slug: "s1", name: "Server 1" } as never,
    serverEpoch: 1,
  } as never);
  useMessageStore.setState({
    currentUserId: "user-me",
    currentChannelId: "ch-main",
    messages: [makeMessage({ id: "main-1", channelId: "ch-main", seq: 10 })],
    isNearBottom: true,
    unreadCounts: {},
  });
}

afterEach(() => {
  cleanup();
  for (const fn of cleanups.splice(0).reverse()) fn();
  api.get = originalGet;
  api.post = originalPost;
  document.hasFocus = originalMainHasFocus;
  for (const win of windows.splice(0)) win.close();
});

test("takeCurrent: false populates companion bucket without overwriting currentChannelId or unread while unfocused", async () => {
  resetStores();
  const { doc } = createCompanionWindow(false);
  useMessageStore.setState({ unreadCounts: { "ch-comp": 3 } });
  const beforeGen = currentMessageWindowRequestGeneration();

  const fetched = [
    makeMessage({ id: "c-1", channelId: "ch-comp", seq: 20 }),
    makeMessage({ id: "c-2", channelId: "ch-comp", seq: 21 }),
  ];
  api.get = (async (url: string) => {
    if (url.startsWith("/messages/channel/ch-comp")) {
      return { data: { messages: fetched, historyLimited: false }, headers: {} } as never;
    }
    return { data: {}, headers: {} } as never;
  }) as typeof api.get;

  await useMessageStore.getState().loadMessages("ch-comp", undefined, {
    takeCurrent: false,
    ownerDocument: doc,
  });

  const state = useMessageStore.getState();
  assert.equal(state.currentChannelId, "ch-main");
  assert.equal(state.messages[0]?.id, "main-1");
  assert.equal(state.channelMessages["ch-comp"]?.length, 2);
  assert.equal(state.unreadCounts["ch-comp"], 3, "unfocused companion load must keep unread intact");
  assert.equal(currentMessageWindowRequestGeneration(), beforeGen, "must not bump main request generation");
});

test("background object window increments unread until focused, then catches up and syncs read", async () => {
  resetStores();
  document.hasFocus = () => false;
  let focused = false;
  const { win, doc } = createCompanionWindow(false);
  doc.hasFocus = () => focused;

  const postedReads: Array<{ url: string; body: unknown }> = [];
  api.post = (async (url: string, body?: unknown) => {
    postedReads.push({ url, body });
    return { data: {} } as never;
  }) as typeof api.post;

  cleanups.push(attachAutoReadDocument(win, doc));
  cleanups.push(
    claimChatReadOwner("ch-comp", {
      ownerDocument: doc,
      ownsMainWindow: false,
      isNearBottom: () => true,
      reopen: () => {},
    }),
  );

  useMessageStore.setState((prev) => ({
    channelMessages: {
      ...prev.channelMessages,
      "ch-comp": [makeMessage({ id: "c-1", channelId: "ch-comp", seq: 10 })],
    },
  }));

  // Live message arrives while object window is in the background.
  useMessageStore.getState().addMessage(makeMessage({ id: "c-2", channelId: "ch-comp", seq: 11 }), "receiver-private");
  assert.equal(useMessageStore.getState().unreadCounts["ch-comp"], 1);
  assert.equal(postedReads.length, 0, "background object window must not mark read");

  // Focusing the object window runs catch-up, clears unread, and syncs seq 11.
  focused = true;
  win.dispatchEvent(new win.FocusEvent("focus"));
  await Promise.resolve();

  assert.equal(useMessageStore.getState().unreadCounts["ch-comp"] ?? 0, 0);
  assert.equal(postedReads.length, 1);
  assert.equal(postedReads[0]?.url, "/channels/ch-comp/read");
  assert.deepEqual(postedReads[0]?.body, { seq: 11 });
});

test("foreground focused and active object window auto-reads immediately while unfocused main window stays unread", async () => {
  resetStores();
  document.hasFocus = () => false;
  const { win, doc } = createCompanionWindow(true);

  const postedReads: Array<{ url: string; body: unknown }> = [];
  api.post = (async (url: string, body?: unknown) => {
    postedReads.push({ url, body });
    return { data: {} } as never;
  }) as typeof api.post;

  cleanups.push(attachAutoReadDocument(win, doc));
  cleanups.push(
    claimChatReadOwner("ch-comp", {
      ownerDocument: doc,
      ownsMainWindow: false,
      isNearBottom: () => true,
      reopen: () => {},
    }),
  );

  // Record explicit user input in the companion window document.
  doc.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true }));

  useMessageStore.getState().addMessage(makeMessage({ id: "c-live", channelId: "ch-comp", seq: 12 }), "receiver-private");
  useMessageStore.getState().addMessage(makeMessage({ id: "m-live", channelId: "ch-main", seq: 11 }), "receiver-private");
  await Promise.resolve();

  assert.equal(useMessageStore.getState().unreadCounts["ch-comp"] ?? 0, 0);
  assert.equal(useMessageStore.getState().unreadCounts["ch-main"], 1);
  assert.deepEqual(postedReads, [{ url: "/channels/ch-comp/read", body: { seq: 12 } }]);
});

test("companion thread panel auto-read and visibility depend on companion window focus and activity", () => {
  resetStores();
  document.hasFocus = () => false;
  useThreadStore.setState({ openParentChannelId: null, openParentMessageId: null, openThreadChannelId: null, taskModal: null } as never);

  let focused = false;
  let atBottom = true;
  const { win, doc } = createCompanionWindow(false);
  doc.hasFocus = () => focused;

  cleanups.push(attachAutoReadDocument(win, doc));
  cleanups.push(registerOpenThreadPanel("thread-comp", () => atBottom, doc));

  assert.equal(isConversationShownRead("thread-comp"), false);
  assert.equal(isOpenThreadReadSaved("thread-comp"), false);
  assert.equal(threadConversationsOnScreen().includes("thread-comp"), false);

  focused = true;
  win.dispatchEvent(new win.FocusEvent("focus"));
  doc.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true }));

  assert.equal(isConversationShownRead("thread-comp"), true);
  assert.equal(threadConversationsOnScreen().includes("thread-comp"), true);
  assert.equal(isOpenThreadReadSaved("thread-comp"), true);

  atBottom = false;
  assert.equal(isOpenThreadReadSaved("thread-comp"), false);
  assert.equal(isConversationShownRead("thread-comp"), false, "scrolled-up companion thread must not appear shown-read");
});

test("resolveThreadChannelForParent and ensureThreadChannelForParent leave openParent/openThread untouched", async () => {
  resetStores();
  useThreadStore.setState({
    openParentChannelId: "ch-main",
    openParentMessageId: "msg-main",
    openThreadChannelId: "thread-main",
    summaries: {},
  } as never);

  api.get = (async () => {
    const err = Object.assign(new Error("Not found"), {
      response: { status: 404, data: { code: "THREAD_NOT_FOUND" } },
    });
    throw err;
  }) as typeof api.get;
  api.post = (async (url: string, body?: unknown) => {
    assert.equal(url, "/channels/ch-2/threads");
    assert.deepEqual(body, { parentMessageId: "msg-2" });
    return { data: { threadChannelId: "thread-2" } } as never;
  }) as typeof api.post;

  const resolved = await useThreadStore.getState().resolveThreadChannelForParent("ch-2", "msg-2");
  assert.deepEqual(resolved, { threadChannelId: null, error: null });

  const ensured = await useThreadStore.getState().ensureThreadChannelForParent("ch-2", "msg-2");
  assert.equal(ensured, "thread-2");

  const threadState = useThreadStore.getState();
  assert.equal(threadState.openParentChannelId, "ch-main");
  assert.equal(threadState.openParentMessageId, "msg-main");
  assert.equal(threadState.openThreadChannelId, "thread-main");
  assert.equal(threadState.summaries["msg-2"]?.threadChannelId, "thread-2");
});

test("ObjectWindowFrameBar and ArtifactWindowFrameBar render the 36px draggable frame bar with bottom seam and IconTile sm", () => {
  const { unmount } = render(
    <ObjectWindowFrameBar icon={<span data-testid="frame-icon">#</span>} title="#proj-workspace" />,
  );
  const bar = document.querySelector('[data-testid="object-window-frame-bar"]');
  assert.ok(bar !== null);
  assert.equal(bar.hasAttribute("data-raft-titlebar"), true);
  const classes = bar.className.split(/\s+/);
  assert.equal(classes.includes("h-[36px]"), true);
  assert.equal(classes.includes("border-b"), true);
  assert.equal(classes.includes("border-line-seam"), true);
  assert.ok(bar.querySelector("button, a, input, select, textarea, [tabindex]") === null, "frame bar must have no interactive descendants");
  assert.ok(bar.querySelector('[data-slot="icon-tile"][data-size="sm"]') !== null, "glyph icon must sit inside IconTile sm");
  assert.equal(bar.textContent?.includes("#proj-workspace"), true);
  assert.ok(document.querySelector('[data-testid="frame-icon"]') !== null);
  unmount();

  const { unmount: unmountAvatar } = render(
    <ObjectWindowFrameBar icon={<span data-testid="avatar-icon">A</span>} iconKind="avatar" title="@alice" />,
  );
  const avatarBar = document.querySelector('[data-testid="object-window-frame-bar"]');
  assert.ok(avatarBar !== null);
  assert.ok(avatarBar.querySelector('[data-slot="icon-tile"]') === null, "avatar iconKind must not double-box inside IconTile");
  assert.ok(document.querySelector('[data-testid="avatar-icon"]') !== null);
  unmountAvatar();

  render(<ArtifactWindowFrameBar title="Object window spec" kind={null} />);
  const artifactBar = document.querySelector('[data-testid="artifact-window-frame-bar"]');
  assert.ok(artifactBar !== null);
  assert.equal(artifactBar.hasAttribute("data-raft-titlebar"), true);
  const artifactClasses = artifactBar.className.split(/\s+/);
  assert.equal(artifactClasses.includes("border-b"), true);
  assert.equal(artifactClasses.includes("border-line-seam"), true);
  assert.ok(artifactBar.querySelector('[data-slot="icon-tile"][data-size="sm"]') !== null);
  assert.equal(artifactBar.textContent?.includes("Object window spec"), true);
});

test("useChatObjectWindowEnabled returns boolean enabled state rather than raw flag object", () => {
  resetStores();
  const host = window as unknown as { raftDesktop?: unknown };
  const prevBridge = host.raftDesktop;
  host.raftDesktop = {
    facts: { objectWindows: true },
    objectWindows: {
      open: async () => ({ ok: true }),
      close: async () => {},
      focus: async () => {},
    },
  };
  cleanups.push(() => {
    resetServerFeatureFlagsForTests();
    if (prevBridge === undefined) delete host.raftDesktop;
    else host.raftDesktop = prevBridge;
  });

  setServerFeatureFlagForTests("server-1", CHAT_OBJECT_WINDOW_FLAG_KEY, false);
  function Probe() {
    return <span data-enabled={String(useChatObjectWindowEnabled())} />;
  }
  render(<Probe />);
  assert.equal(document.querySelector("[data-enabled]")?.getAttribute("data-enabled"), "false");

  act(() => {
    setServerFeatureFlagForTests("server-1", CHAT_OBJECT_WINDOW_FLAG_KEY, true);
  });
  assert.equal(document.querySelector("[data-enabled]")?.getAttribute("data-enabled"), "true");
});

test("initial unfocused companion load preserves unread and catches up when companion window focuses", async () => {
  resetStores();
  let focused = false;
  const { win, doc } = createCompanionWindow(false);
  doc.hasFocus = () => focused;
  useMessageStore.setState({ unreadCounts: { "ch-init": 2 } });

  const postedReads: Array<{ url: string; body: unknown }> = [];
  api.get = (async () => ({
    data: { messages: [makeMessage({ id: "i-1", channelId: "ch-init", seq: 30 })], historyLimited: false },
    headers: {},
  })) as typeof api.get;
  api.post = (async (url: string, body?: unknown) => {
    postedReads.push({ url, body });
    return { data: {} } as never;
  }) as typeof api.post;

  cleanups.push(attachAutoReadDocument(win, doc));
  cleanups.push(
    claimChatReadOwner("ch-init", {
      ownerDocument: doc,
      ownsMainWindow: false,
      isNearBottom: () => true,
      reopen: () => {},
    }),
  );

  await useMessageStore.getState().loadMessages("ch-init", undefined, {
    takeCurrent: false,
    ownerDocument: doc,
  });
  assert.equal(useMessageStore.getState().unreadCounts["ch-init"], 2);
  assert.equal(postedReads.length, 0);

  focused = true;
  win.dispatchEvent(new win.FocusEvent("focus"));
  await Promise.resolve();

  assert.equal(useMessageStore.getState().unreadCounts["ch-init"] ?? 0, 0);
  assert.deepEqual(postedReads, [{ url: "/channels/ch-init/read", body: { seq: 30 } }]);
});

test("loadMessageContext with takeCurrent: false clears loading on thread redirect and keeps contextLoadError on fallback", async () => {
  resetStores();
  useMessageStore.setState({ highlightedMessageId: "main-highlight" });

  api.get = (async () => ({
    data: { canonicalTarget: { kind: "thread", channelId: "ch-comp", messageId: "m-1", threadParentMessageId: "p-1" } },
    headers: {},
  })) as typeof api.get;
  await useMessageStore.getState().loadMessageContext("ch-comp", "m-1", { takeCurrent: false });
  assert.equal(useMessageStore.getState().channelWindowMeta["ch-comp"]?.loading, false);
  assert.equal(useMessageStore.getState().highlightedMessageId, "main-highlight");

  api.get = (async (url: string) => {
    if (url.startsWith("/messages/context/")) {
      const err = Object.assign(new Error("Not found"), { response: { status: 404, data: {} } });
      throw err;
    }
    return { data: { messages: [makeMessage({ id: "fallback-1", channelId: "ch-comp", seq: 40 })], historyLimited: false }, headers: {} } as never;
  }) as typeof api.get;
  await useMessageStore.getState().loadMessageContext("ch-comp", "missing-id", { takeCurrent: false });
  const meta = useMessageStore.getState().channelWindowMeta["ch-comp"];
  assert.equal(meta?.loading, false);
  assert.equal(typeof meta?.contextLoadError, "string");
  assert.equal(useMessageStore.getState().highlightedMessageId, "main-highlight");
  assert.equal(useMessageStore.getState().contextLoadError, null);
});

test("batchAddMessages auto-reads a focused active companion window while keeping unfocused ones unread", async () => {
  resetStores();
  document.hasFocus = () => false;
  const { win: fgWin, doc: fgDoc } = createCompanionWindow(true);
  const { doc: bgDoc } = createCompanionWindow(false);

  const postedReads: Array<{ url: string; body: unknown }> = [];
  api.post = (async (url: string, body?: unknown) => {
    postedReads.push({ url, body });
    return { data: {} } as never;
  }) as typeof api.post;

  cleanups.push(attachAutoReadDocument(fgWin, fgDoc));
  cleanups.push(
    claimChatReadOwner("ch-fg", {
      ownerDocument: fgDoc,
      ownsMainWindow: false,
      isNearBottom: () => true,
      reopen: () => {},
    }),
  );
  cleanups.push(
    claimChatReadOwner("ch-bg", {
      ownerDocument: bgDoc,
      ownsMainWindow: false,
      isNearBottom: () => true,
      reopen: () => {},
    }),
  );

  fgDoc.dispatchEvent(new fgWin.MouseEvent("pointerdown", { bubbles: true }));
  useMessageStore.getState().batchAddMessages([
    makeMessage({ id: "fg-1", channelId: "ch-fg", seq: 51 }),
    makeMessage({ id: "bg-1", channelId: "ch-bg", seq: 52 }),
  ]);
  await Promise.resolve();

  assert.equal(useMessageStore.getState().unreadCounts["ch-fg"] ?? 0, 0);
  assert.equal(useMessageStore.getState().unreadCounts["ch-bg"], 1);
  assert.deepEqual(postedReads, [{ url: "/channels/ch-fg/read", body: { seq: 51 } }]);
});

test("stale main-window loadMessages resolving or rejecting after switching channels keeps active channel state", async () => {
  resetStores();
  const deferred = new Map<string, {
    resolve: (value: { data: { messages: ReturnType<typeof makeMessage>[]; historyLimited: boolean }; headers: Record<string, string> }) => void;
    reject: (reason?: unknown) => void;
  }>();
  api.get = ((url: string) => new Promise((resolve, reject) => {
    const channelId = url.split("/messages/channel/")[1]?.split("?")[0] ?? "";
    deferred.set(channelId, { resolve: resolve as never, reject });
  })) as typeof api.get;

  const loadA = useMessageStore.getState().loadMessages("ch-a");
  const loadB = useMessageStore.getState().loadMessages("ch-b");

  deferred.get("ch-b")?.resolve({
    data: { messages: [makeMessage({ id: "msg-b", channelId: "ch-b", seq: 20 })], historyLimited: false },
    headers: {},
  });
  await loadB;
  assert.equal(useMessageStore.getState().currentChannelId, "ch-b");
  assert.deepEqual(useMessageStore.getState().messages.map((m) => m.id), ["msg-b"]);
  assert.equal(useMessageStore.getState().loading, false);

  deferred.get("ch-a")?.resolve({
    data: { messages: [makeMessage({ id: "msg-a", channelId: "ch-a", seq: 10 })], historyLimited: false },
    headers: {},
  });
  await loadA;
  assert.equal(useMessageStore.getState().currentChannelId, "ch-b");
  assert.deepEqual(useMessageStore.getState().messages.map((m) => m.id), ["msg-b"]);
  assert.equal(useMessageStore.getState().loading, false);
  assert.deepEqual(useMessageStore.getState().channelMessages["ch-a"]?.map((m) => m.id), ["msg-a"]);

  const loadA2 = useMessageStore.getState().loadMessages("ch-a2");
  const loadB2 = useMessageStore.getState().loadMessages("ch-b2");
  deferred.get("ch-a2")?.reject(new Error("network down"));
  await loadA2;
  assert.equal(useMessageStore.getState().currentChannelId, "ch-b2");
  assert.equal(useMessageStore.getState().loading, true, "stale rejection from A2 must not clear B2 loading");
  assert.equal(useMessageStore.getState().channelWindowMeta["ch-a2"]?.loading, false);

  deferred.get("ch-b2")?.resolve({
    data: { messages: [makeMessage({ id: "msg-b2", channelId: "ch-b2", seq: 30 })], historyLimited: false },
    headers: {},
  });
  await loadB2;
  assert.equal(useMessageStore.getState().loading, false);
  assert.deepEqual(useMessageStore.getState().messages.map((m) => m.id), ["msg-b2"]);
});

test("main-window current-channel live append auto-read does not fire notifyChannelReadLocally, while companion auto-read does", () => {
  resetStores();
  forgetSkippedSeenRead("ch-main");
  forgetSkippedSeenRead("ch-comp");
  useThreadStore.setState({ openParentChannelId: null, openParentMessageId: null, openThreadChannelId: null, taskModal: null } as never);
  document.hasFocus = () => true;
  markCurrentBrowserTabActiveForAutoRead();
  rememberExplicitAutoReadUserActivity();
  const readEvents: string[] = [];
  cleanups.push(registerChannelReadListener((id) => readEvents.push(id)));
  cleanups.push(() => {
    forgetExplicitAutoReadUserActivity();
    releaseCurrentBrowserTabForAutoRead();
  });
  api.post = (async () => ({ data: {} }) as never) as typeof api.post;

  useMessageStore.getState().addMessage(makeMessage({ id: "main-2", channelId: "ch-main", seq: 11 }), "receiver-private");
  assert.deepEqual(readEvents, []);
  assert.equal(useMessageStore.getState().unreadCounts["ch-main"] ?? 0, 0);

  document.hasFocus = () => false;
  const { win, doc } = createCompanionWindow(true);
  cleanups.push(attachAutoReadDocument(win, doc));
  cleanups.push(
    claimChatReadOwner("ch-comp", {
      ownerDocument: doc,
      ownsMainWindow: false,
      isNearBottom: () => true,
      reopen: () => {},
    }),
  );
  useMessageStore.setState((prev) => ({
    unreadCounts: { ...prev.unreadCounts, "ch-comp": 1 },
  }));
  doc.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true }));
  useMessageStore.getState().addMessage(makeMessage({ id: "comp-1", channelId: "ch-comp", seq: 21 }), "receiver-private");

  assert.equal(useMessageStore.getState().unreadCounts["ch-comp"] ?? 0, 0);
  assert.deepEqual(readEvents, ["ch-comp"]);
});

const EMPTY_BUCKET: Message[] = [];
const stubFormatMessage: IntlShape["formatMessage"] = ((descriptor: { id?: string | number }) => String(descriptor.id ?? "")) as IntlShape["formatMessage"];
const passThroughIngress = (incoming: readonly Message[]) => [...incoming];
const noop = () => {};

function ThreadTimelineMountProbe({ threadChannelId, parentMessageId }: { threadChannelId: string; parentMessageId: string }) {
  const [messages, setMessages] = useState<Message[]>([]);
  useThreadTimeline({
    threadChannelId,
    explicitThreadChannelId: threadChannelId,
    parentMessageId,
    parentTaskId: null,
    focusedMessageId: null,
    isTaskModalSurface: false,
    threadBucket: EMPTY_BUCKET,
    messages,
    setMessages,
    coerceThreadIngress: passThroughIngress,
    consumeFocusedMessage: noop,
    formatMessage: stubFormatMessage,
  });
  return <div data-testid={`probe-${threadChannelId}`} />;
}

test("main-window thread open clears unread immediately even when unfocused, while object-window thread defers until focused", async () => {
  resetStores();
  const realClearThreadUnread = useThreadStore.getState().clearThreadUnread;
  const cleared: string[] = [];
  useThreadStore.setState({
    openParentChannelId: "ch-main",
    openParentMessageId: "parent-main",
    openThreadChannelId: "thread-main",
    clearThreadUnread: (id: string) => {
      cleared.push(id);
    },
  } as never);
  cleanups.push(() => {
    useThreadStore.setState({ clearThreadUnread: realClearThreadUnread } as never);
  });

  api.get = (async () => ({ data: { messages: [], historyLimited: false }, headers: {} })) as typeof api.get;
  document.hasFocus = () => false;

  // Main window: must keep pre-flag-on behavior (clears thread unread immediately on mount).
  const mainRender = render(<ThreadTimelineMountProbe threadChannelId="thread-main" parentMessageId="parent-main" />);
  await act(async () => {
    await Promise.resolve();
  });
  assert.deepEqual(cleared, ["thread-main"]);
  mainRender.unmount();

  // Object window: defers clearThreadUnread while unfocused, then clears on focus catch-up.
  cleared.length = 0;
  let objFocused = false;
  const { win, doc } = createCompanionWindow(false);
  doc.hasFocus = () => objFocused;
  cleanups.push(attachAutoReadDocument(win, doc));
  cleanups.push(registerOpenThreadPanel("thread-obj", () => true, doc));

  render(
    <OwnerDocumentContext value={{ doc, win }}>
      <ObjectWindowContext value={{ name: "raft-object-window-obj", doc, win, close: noop }}>
        <ThreadTimelineMountProbe threadChannelId="thread-obj" parentMessageId="parent-obj" />
      </ObjectWindowContext>
    </OwnerDocumentContext>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  assert.deepEqual(cleared, [], "unfocused object window thread must defer clearThreadUnread");

  objFocused = true;
  await act(async () => {
    win.dispatchEvent(new win.FocusEvent("focus"));
    await Promise.resolve();
  });
  assert.deepEqual(cleared, ["thread-obj"]);
});

test("focusing main window keeps background object-window channel unread", async () => {
  resetStores();
  forgetSkippedSeenRead("ch-bg-obj");
  document.hasFocus = () => true;
  const { win, doc } = createCompanionWindow(false);
  useMessageStore.setState({ unreadCounts: { "ch-bg-obj": 2 } });

  const postedReads: string[] = [];
  api.post = (async (url: string) => {
    postedReads.push(url);
    return { data: {} } as never;
  }) as typeof api.post;

  cleanups.push(attachAutoReadDocument(win, doc));
  cleanups.push(
    claimChatReadOwner("ch-bg-obj", {
      ownerDocument: doc,
      ownsMainWindow: false,
      isNearBottom: () => true,
      reopen: noop,
    }),
  );

  // Simulate background load leaving skipped catch-up pending on the unfocused object window.
  await useMessageStore.getState().loadMessages("ch-bg-obj", undefined, {
    takeCurrent: false,
    ownerDocument: doc,
  }).catch(() => {});
  useMessageStore.getState().addMessage(makeMessage({ id: "bg-obj-1", channelId: "ch-bg-obj", seq: 61 }), "receiver-private");
  assert.equal(useMessageStore.getState().unreadCounts["ch-bg-obj"], 3);

  markCurrentBrowserTabActiveForAutoRead();
  rememberExplicitAutoReadUserActivity();
  cleanups.push(() => {
    forgetExplicitAutoReadUserActivity();
    releaseCurrentBrowserTabForAutoRead();
  });
  window.dispatchEvent(new window.FocusEvent("focus"));
  document.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  await Promise.resolve();

  assert.equal(useMessageStore.getState().unreadCounts["ch-bg-obj"], 3);
  assert.equal(postedReads.some((url) => url.includes("ch-bg-obj")), false);
});

test("detaching an object window removes listeners so subsequent focus does not mark read", async () => {
  resetStores();
  forgetSkippedSeenRead("ch-detach");
  let focused = false;
  const { win, doc } = createCompanionWindow(false);
  doc.hasFocus = () => focused;
  useMessageStore.setState({ unreadCounts: { "ch-detach": 2 } });

  api.get = (async () => ({
    data: { messages: [makeMessage({ id: "d-1", channelId: "ch-detach", seq: 70 })], historyLimited: false },
    headers: {},
  })) as typeof api.get;
  const postedReads: string[] = [];
  api.post = (async (url: string) => {
    postedReads.push(url);
    return { data: {} } as never;
  }) as typeof api.post;

  const detachDoc = attachAutoReadDocument(win, doc);
  const releaseOwner = claimChatReadOwner("ch-detach", {
    ownerDocument: doc,
    ownsMainWindow: false,
    isNearBottom: () => true,
    reopen: noop,
  });

  await useMessageStore.getState().loadMessages("ch-detach", undefined, {
    takeCurrent: false,
    ownerDocument: doc,
  });
  assert.equal(useMessageStore.getState().unreadCounts["ch-detach"], 2);
  assert.deepEqual(postedReads, []);

  // Unmount/detach the object window before focusing it.
  releaseOwner();
  detachDoc();

  focused = true;
  win.dispatchEvent(new win.FocusEvent("focus"));
  doc.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true }));
  await Promise.resolve();

  assert.equal(useMessageStore.getState().unreadCounts["ch-detach"], 2);
  assert.deepEqual(postedReads, []);
});

test("same-channel live append in companion window checks channelWindowMeta hasNewer", async () => {
  resetStores();
  document.hasFocus = () => false;
  const { win, doc } = createCompanionWindow(true);

  const postedReads: Array<{ url: string; body: unknown }> = [];
  api.post = (async (url: string, body?: unknown) => {
    postedReads.push({ url, body });
    return { data: {} } as never;
  }) as typeof api.post;

  cleanups.push(attachAutoReadDocument(win, doc));
  cleanups.push(
    claimChatReadOwner("ch-main", {
      ownerDocument: doc,
      ownsMainWindow: false,
      isNearBottom: () => true,
      reopen: noop,
    }),
  );
  // Main view is on latest (state.hasNewer = false), while companion bucket marks hasNewer: true.
  useMessageStore.setState((prev) => ({
    hasNewer: false,
    isNearBottom: false,
    channelWindowMeta: {
      ...prev.channelWindowMeta,
      "ch-main": {
        loading: false,
        loadingOlder: false,
        loadingNewer: false,
        hasMore: false,
        hasNewer: true,
        hasGap: false,
        historyLimited: false,
        contextLoadError: null,
        contextNotFoundTraceId: null,
      },
    },
  }));
  doc.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true }));
  useMessageStore.getState().addMessage(makeMessage({ id: "main-older-view", channelId: "ch-main", seq: 25 }), "receiver-private");
  await Promise.resolve();

  assert.equal(useMessageStore.getState().unreadCounts["ch-main"], 1, "companion must not auto-read older context window when channelWindowMeta.hasNewer is true");
  assert.deepEqual(postedReads, []);
});
