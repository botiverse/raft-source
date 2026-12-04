import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act } from "react";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import type { NavigateFunction } from "react-router-dom";
import { TestIntlProvider } from "./helpers/intl";
import api from "../src/api/client";
import { ChatPanel } from "../src/features/channel/ChatPanel";
import { __resetChannelWindowOpenForTest } from "../src/store/channelWindowOpen";
import { useAuthStore } from "../src/store/authStore";
import type { User } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import { useMessageStore } from "../src/store/messageStore";
import type { Message } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import { useTaskStore } from "../src/store/taskStore";
import { useThreadStore } from "../src/store/threadStore";

// #triage:#555: a ChatPanel loads around the URL's `msg` only when it is its
// own: not the previous Search/Activity row's (the slot switches before the
// router commits), and a thread's reply leaving the URL with its thread
// doesn't reload the channel.

const SERIAL = {};
const GENERAL = "url-focus-general";
const OTHER = "url-focus-other";
const originalHasFocus = document.hasFocus.bind(document);
const originalGet = api.get.bind(api);

window.matchMedia = window.matchMedia ?? (() => ({
  matches: false,
  media: "",
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
}));

globalThis.IntersectionObserver = globalThis.IntersectionObserver ?? class {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
} as typeof IntersectionObserver;

globalThis.ResizeObserver = globalThis.ResizeObserver ?? class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as typeof ResizeObserver;

HTMLElement.prototype.scrollIntoView = HTMLElement.prototype.scrollIntoView ?? function scrollIntoView() {};
HTMLElement.prototype.scrollTo = HTMLElement.prototype.scrollTo ?? function scrollTo() {};

afterEach(() => {
  cleanup();
  document.hasFocus = originalHasFocus;
  api.get = originalGet as typeof api.get;
  useAuthStore.setState({ user: null, accessToken: null, refreshToken: null, initialized: false, loading: false });
  useChannelStore.setState({ channels: [], dmChannels: [], channelActivity: {} });
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useServerStore.setState({ current: null, members: [] });
  useTaskStore.setState({ tasks: [], currentChannelId: null });
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  __resetChannelWindowOpenForTest();
});

function makeUser(): User {
  return {
    id: "user-1",
    email: "owner@example.com",
    name: "owner",
    displayName: "Owner",
    description: null,
    avatarUrl: null,
    emailVerified: true,
    preferredLanguage: null,
    preferredTimezone: "UTC",
    autoTranslationEnabled: false,
    preferredTranslationDisplay: "original",
    preferredTimeFormat: null,
    preferredMessageBodyFontSize: null,
    referralSource: null,
    referralSourceOther: null,
    referralSourceSkippedAt: null,
  };
}

function makeChannel(id: string, name: string, type: Channel["type"]): Channel {
  return {
    id,
    serverId: "server-1",
    name,
    description: null,
    type,
    joined: true,
    activityMuteSupported: false,
    createdAt: "2026-07-10T00:00:00.000Z",
  };
}

function row(channelId: string, seq: number): Message {
  return {
    id: `${channelId}-${seq}`,
    seq,
    channelId,
    senderType: "agent",
    senderId: "agent-1",
    senderName: "Assistant",
    messageType: "chat",
    content: `message ${seq}`,
    createdAt: new Date(Date.UTC(2026, 6, 10, 6, 0, seq)).toISOString(),
  };
}

let loads: string[] = [];

function setChatState(general: Channel, other: Channel) {
  loads = [];
  api.get = (async (url: string) => {
    if (url === "/messages/forward/enabled") return { data: { enabled: false } };
    if (url.endsWith("/members")) return { data: { humans: [], agents: [] } };
    if (url.endsWith("/notification-settings")) return { data: { activityMuted: false } };
    // A shown channel reads the viewer's authority there (useChannelAuthority): its own row.
    const row = [general, other].find((channel) => url === `/channels/${channel.id}`);
    if (row) return { data: { ...row, channelCapabilities: {} } };
    return { data: {} };
  }) as typeof api.get;

  useAuthStore.setState({
    user: makeUser(),
    accessToken: "token",
    refreshToken: "refresh",
    initialized: true,
    loading: false,
  });
  useServerStore.setState({
    current: {
      id: "server-1",
      name: "Server",
      slug: "server",
      ownerId: "user-1",
      onboardingAgentId: null,
      hideHumansFromMembers: false,
      plan: "free",
      planDowngradedAt: null,
      role: "member",
      createdAt: "2026-07-10T00:00:00.000Z",
    },
    members: [],
    billing: null,
    sidebarOrder: {
      channelOrder: [],
      agentOrder: [],
      dmOrder: [],
      channelSortMode: "manual",
      jointChannelSortMode: "manual",
      dmSortMode: "manual",
      pinnedSortMode: "manual",
      pinnedChannelIds: [],
      pinnedAgentIds: [],
      pinnedOrder: [],
      hiddenDmIds: [],
      channelPanelTabOrder: [],
      agentPanelTabOrder: [],
    },
    loadBilling: async () => {},
  });
  useChannelStore.setState({
    channels: [general, other],
    dmChannels: [],
    channelActivity: { [GENERAL]: null, [OTHER]: null },
  });
  useTaskStore.setState({
    tasks: [],
    currentChannelId: GENERAL,
    loadTasks: async () => {},
  });
  const meta = {
    loading: false, loadingOlder: false, loadingNewer: false, loadingGap: false,
    hasMore: false, hasNewer: false, hasGap: false, historyLimited: false, contextLoadError: null,
  };
  // A chat that loads takes the current channel over, as the store loaders
  // do. `cutOffNextGeneralLoad`: #general's next load never settles (the
  // popover's load supersedes it), so its window meta stays loading.
  const loader = (kind: string) => (channelId: string, messageId?: unknown) => {
    loads.push(typeof messageId === "string" ? `${kind}:${channelId}:${messageId}` : `${kind}:${channelId}`);
    const cutOff = false;
    useMessageStore.setState((state) => ({
      currentChannelId: channelId,
      messages: state.channelMessages[channelId] ?? [],
      channelWindowMeta: { ...state.channelWindowMeta, [channelId]: { ...meta, loading: cutOff } },
      historyFetchedChannels: { ...state.historyFetchedChannels, [channelId]: !cutOff },
    }));
    return cutOff ? new Promise<void>(() => {}) : Promise.resolve();
  };
  useMessageStore.setState({
    currentUserId: "user-1",
    channelMessages: { [GENERAL]: [row(GENERAL, 1)], [OTHER]: [row(OTHER, 1)] },
    channelWindowMeta: { [GENERAL]: meta, [OTHER]: meta },
    historyFetchedChannels: { [GENERAL]: true, [OTHER]: true },
    lastSeq: 1,
    isNearBottom: true,
    unreadCounts: {},
    drafts: {},
    loadMessages: loader("latest"),
    loadMessageContext: loader("context"),
    loadMessageWindowSilent: loader("remembered"),
    loadOlderMessages: async () => {},
    loadNewerMessages: async () => {},
  });
}

let navigate!: NavigateFunction;
function NavigateHandle() {
  navigate = useNavigate();
  return null;
}

function Screen({ channel, path }: { channel: Channel; path: string }) {
  return (
    <MemoryRouter initialEntries={[path]}>
      <NavigateHandle />
      <ChatPanel channel={channel} />
    </MemoryRouter>
  );
}

const general = makeChannel(GENERAL, "general", "channel");
const other = makeChannel(OTHER, "other", "channel");

test("an Activity slot switched to the next row before its URL lands never asks for the previous row's message in it", SERIAL, async () => {
  setChatState(general, other);
  const x = `${GENERAL}-1`;
  const y = `${OTHER}-1`;
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<Screen channel={general} path={`/s/server/activity?open=channel:${GENERAL}&msg=${x}`} />, { wrapper: TestIntlProvider });
  });
  assert.deepEqual(loads, [`context:${GENERAL}:${x}`]);

  // The store shows the next row; the router still has the previous row's open=/msg=.
  await act(async () => {
    view.rerender(<Screen channel={other} path={`/s/server/activity?open=channel:${GENERAL}&msg=${x}`} />);
  });
  assert.ok(!loads.includes(`context:${OTHER}:${x}`), "the previous row's message is not read in the next row's channel");
  assert.deepEqual(loads.filter((load) => load.includes(OTHER)), [], "nor its latest page first: the load waits for the URL");
  await act(async () => {
    navigate(`/s/server/activity?open=channel:${OTHER}&msg=${y}`, { replace: true });
  });
  assert.equal(loads.at(-1), `context:${OTHER}:${y}`);
});

test("a thread's msg leaving the URL (its reply retired or closed, its parent on a retarget) doesn't reload the channel; the channel's own msg leaving does", SERIAL, async () => {
  setChatState(general, other);
  const parentA = `${GENERAL}-1`;
  await act(async () => {
    render(<Screen channel={general} path={`/s/server/channel/${GENERAL}?msg=reply-a&thread=${GENERAL}:${parentA}`} />, { wrapper: TestIntlProvider });
  });
  const afterMount = loads.length;
  assert.equal(afterMount, 1);

  // The reply located, its focus retires: rightPanelUrlSync drops its msg, the thread stays.
  await act(async () => {
    navigate(`/s/server/channel/${GENERAL}?thread=${GENERAL}:${parentA}`, { replace: true });
  });
  assert.equal(loads.length, afterMount, "no channel reload for a retired thread reply");
  // Another reply link in the same thread (a new msg: the channel's loader runs, as before).
  await act(async () => {
    navigate(`/s/server/channel/${GENERAL}?msg=reply-a2&thread=${GENERAL}:${parentA}`, { replace: true });
  });
  const beforeSwitch = loads.length;

  // Switched to thread B: rightPanelUrlSync drops thread A's reply.
  await act(async () => {
    navigate(`/s/server/channel/${GENERAL}?thread=${GENERAL}:parent-b`, { replace: true });
  });
  // Thread B closed.
  await act(async () => {
    navigate(`/s/server/channel/${GENERAL}`, { replace: true });
  });
  assert.equal(loads.length, beforeSwitch, "no channel reload for a thread's msg");

  // The parent's msg (the channel's focus beside its thread) leaving with the thread kept still reopens the channel, as before.
  await act(async () => {
    navigate(`/s/server/channel/${GENERAL}?msg=${parentA}&thread=${GENERAL}:${parentA}`, { replace: true });
  });
  assert.equal(loads.at(-1), `context:${GENERAL}:${parentA}`);
  const beforeRetarget = loads.length;
  // Retargeted to thread Q: rightPanelUrlSync drops the old parent with it. The window around P stays.
  await act(async () => {
    navigate(`/s/server/channel/${GENERAL}?thread=${GENERAL}:parent-q`, { replace: true });
  });
  assert.equal(loads.length, beforeRetarget, "no channel reload for a parent msg leaving with its thread");

  await act(async () => {
    navigate(`/s/server/channel/${GENERAL}?msg=${parentA}&thread=${GENERAL}:${parentA}`, { replace: true });
  });
  const beforeDrop = loads.length;
  await act(async () => {
    navigate(`/s/server/channel/${GENERAL}?thread=${GENERAL}:${parentA}`, { replace: true });
  });
  assert.equal(loads.length, beforeDrop + 1);
});

test("switching from a thread slot to a channel slot waits for the URL too", SERIAL, async () => {
  setChatState(general, other);
  const y = `${OTHER}-1`;
  await act(async () => {
    render(<Screen channel={other} path={`/s/server/activity?open=thread:thread-t&msg=reply-t&thread=${GENERAL}:${GENERAL}-1`} />, { wrapper: TestIntlProvider });
  });
  assert.deepEqual(loads, [], "the thread slot's URL is not this channel's: no read yet");
  await act(async () => {
    navigate(`/s/server/activity?open=channel:${OTHER}&msg=${y}`, { replace: true });
  });
  assert.deepEqual(loads, [`context:${OTHER}:${y}`]);
});

test("a channel page with a stray open= still loads its own channel", SERIAL, async () => {
  setChatState(general, other);
  const m = `${OTHER}-1`;
  await act(async () => {
    render(<Screen channel={other} path={`/s/server/channel/${OTHER}?open=channel:${GENERAL}&msg=${m}`} />, { wrapper: TestIntlProvider });
  });
  assert.deepEqual(loads, [`context:${OTHER}:${m}`]);
});
