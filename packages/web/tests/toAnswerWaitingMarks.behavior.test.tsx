/**
 * "Waiting on you" outside the To answer filter (#raft-architecture:#65, artin's v13), behind
 * to_answer_list:
 * - Activity's head: "x unread · x to answer" whatever the filter (no "x in progress" count, flag
 *   or not: artin), the last part
 *   gone at 0; "x unread" and "x to answer" choose those filters. Flag off: the line as before,
 *   nothing to press.
 * - A row whose conversation has cards waiting carries the tag ("Needs your answer", "2 need your
 *   answer"); it goes the moment the card ends.
 * - The same counts mark a thread's summary in the channel, a task's card, and the sidebar channel
 *   (a square light, named for screen readers).
 */
// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";
import { TO_ANSWER_LIST_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { ToAnswerItem } from "@botiverse/raft-shared";

vi.mock("../src/api/socket", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/socket")>();
  const socket = { on: () => socket, off: () => socket, emit: () => socket, connected: false };
  return { ...actual, getSocket: () => socket, connectSocket: () => {}, disconnectSocket: () => {} };
});

const { default: api } = await import("../src/api/client");
const { ThreadsInbox } = await import("../src/features/thread/ThreadsInbox");
const { InlineThreadReplies } = await import("../src/components/message/InlineThreadReplies");
const { TaskReplyCount } = await import("../src/components/task/TaskChipList");
const { ChannelRow } = await import("../src/features/sidebar/rows/ChannelRow");
const { useAuthStore } = await import("../src/store/authStore");
import type { User } from "../src/store/authStore";
const { useChannelStore } = await import("../src/store/channelStore");
import type { Channel } from "../src/store/channelStore";
const { DEFAULT_SIDEBAR_ORDER } = await import("../src/store/events/serverEvents");
const { cancelInboxBackgroundRefresh, useInboxStore } = await import("../src/store/inboxStore");
import type { InboxItem } from "../src/store/inboxStore";
const { useServerStore } = await import("../src/store/serverStore");
const { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { TO_ANSWER_ENDED_LINGER_MS, applyToAnswerChanged, resetToAnswerStore, useToAnswerStore } = await import("../src/store/toAnswerStore");
import type { Task } from "../src/store/taskStore";
const { TestIntlProvider } = await import("./helpers/intl");
const { useToAnswerWaitingInThreadOf } = await import("../src/store/toAnswerWaiting");
const { useToAnswerListLive } = await import("../src/features/thread/useToAnswerListLive");

const SERVER_ID = "server-1";
const originalApi = { get: api.get, post: api.post };

const CHANNEL: Channel = {
  id: "ch-design", serverId: SERVER_ID, name: "design", description: null, type: "channel", joined: true,
  activityMuteSupported: false, createdAt: "2026-11-22T00:00:00.000Z",
};
const OTHER_CHANNEL: Channel = { ...CHANNEL, id: "ch-research", name: "research" };

const channelItem = (channel: Channel): InboxItem => ({
  kind: "channel",
  channelId: channel.id,
  channelName: channel.name,
  channelType: "channel",
  lastMessageId: `msg-${channel.id}`,
  latestActivitySeq: "10",
  firstUnreadMessageId: null,
  firstMentionMessageId: null,
  unreadCount: 0,
  hasMention: false,
  lastMessageAt: "2026-12-08T09:00:00.000Z",
  lastMessagePreview: "a note",
  lastMessageSenderId: "user-alice",
  lastMessageSenderName: "Alice",
  lastMessageSenderType: "user",
  latestDelegatedBy: null,
  latestRetracted: false,
}) as unknown as InboxItem;

const card = (messageId: string, conversation: ToAnswerItem["conversation"]): ToAnswerItem => ({
  messageId,
  kind: "question",
  addressee: "you",
  conversation,
  requester: { type: "agent", id: "agent-1", name: "Lagoon" },
  text: "Which empty state?",
  moreQuestions: 0,
  createdAt: "2026-12-08T09:00:00.000Z",
  expiresAt: null,
});
const IN_DESIGN = { id: CHANNEL.id, type: "channel", name: "design" };
const IN_THREAD = { id: "thread-1", type: "thread", name: "", parent: IN_DESIGN, parentMessageId: "msg-root" };
// As the server sends them (toAnswerList conversationsOf): a task's conversation carries no parent message;
// a local thread that names neither (an older server's Joint thread) is found by its own id.
const IN_TASK = { id: "task-conv-7", type: "task", name: "task-7", parent: { id: "ch-release", type: "channel", name: "release-plan" } };
const IN_JOINT_THREAD = { id: "joint-thread-local", type: "thread", name: "thread-abc" };
const IN_HOST_THREAD = { id: "host-thread", type: "thread", name: "", parent: { id: "ch-release", type: "channel", name: "release-plan" }, parentMessageId: "msg-host" };

let toAnswerItems: ToAnswerItem[] = [];

function installApi() {
  Object.assign(api, {
    get: async (url: string) => (url === "/actions/to-answer"
      ? { data: { items: toAnswerItems, count: toAnswerItems.length }, headers: {} }
      : { data: {}, headers: {} }),
    post: async () => ({ data: {}, headers: {} }),
  });
}

beforeEach(() => {
  installApi();
  useAuthStore.setState({ user: { id: "user-me", name: "me", displayName: "Me" } as User, accessToken: "token", refreshToken: "refresh", initialized: true, loading: false });
  useServerStore.setState({
    current: { id: SERVER_ID, name: "Server 1", slug: SERVER_ID, ownerId: "user-me", role: "member", plan: "free", hideHumansFromMembers: false, createdAt: "2026-11-22T00:00:00.000Z" },
    servers: [],
    members: [],
    sidebarOrder: { ...DEFAULT_SIDEBAR_ORDER },
  } as never);
  useChannelStore.setState({ channels: [CHANNEL, OTHER_CHANNEL], dmChannels: [], loungeChannels: [], channelActivity: {}, loading: false, dmsLoading: false } as never);
  useInboxStore.setState({
    items: [channelItem(CHANNEL), channelItem(OTHER_CHANNEL)],
    groups: [],
    filter: "all",
    scope: null,
    channelFilterId: null,
    loading: false,
    loadingMore: false,
    hasMore: false,
    loaded: true,
    totalCount: 12,
    totalUnreadCount: 4,
    activeUnreadCount: 4,
    objectCount: 0,
    objectUnreadCount: 0,
    loadInbox: async () => {},
  } as never);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  cancelInboxBackgroundRefresh();
  Object.assign(api, originalApi);
  toAnswerItems = [];
  resetToAnswerStore();
  resetServerFeatureFlagsForTests();
  localStorage.clear();
  useInboxStore.setState(useInboxStore.getInitialState(), true);
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [] } as never);
  useServerStore.setState({ current: null, servers: [], members: [], sidebarOrder: DEFAULT_SIDEBAR_ORDER } as never);
});

async function renderInbox() {
  await act(async () => {
    render(
      <MemoryRouter initialEntries={[`/s/${SERVER_ID}/activity`]}>
        <ThreadsInbox />
      </MemoryRouter>,
      { wrapper: TestIntlProvider },
    );
  });
}

const headText = () => screen.getByTestId("inbox-header").textContent ?? "";
const rowOf = (channel: Channel) => {
  const row = document.querySelector(`[data-inbox-key="channel:${channel.id}"]`);
  assert.equal(row !== null, true, `${channel.name}'s row`);
  return row as HTMLElement;
};
const tagIn = (root: ParentNode, testId: string) => root.querySelector(`[data-testid="${testId}"]`)?.textContent ?? null;

test("flag on: the head goes on with the cards to answer; the row with a card carries the tag", async () => {
  setServerFeatureFlagForTests(SERVER_ID, TO_ANSWER_LIST_FEATURE_FLAG_KEY, true);
  toAnswerItems = [card("q1", IN_DESIGN), card("q2", IN_THREAD), card("q3", IN_TASK)];
  await renderInbox();
  assert.equal(headText().includes("4 unread · 3 to answer"), true, headText());
  assert.equal(headText().includes("in progress"), false, "no count of conversations in progress");
  assert.equal(tagIn(rowOf(CHANNEL), "conversation-card-waiting-on-you"), "Needs your answer", "the channel's own card, not its thread's");
  assert.equal(tagIn(rowOf(OTHER_CHANNEL), "conversation-card-waiting-on-you"), null, "no card, no tag");
  // The row's name says it too.
  const trigger = rowOf(CHANNEL).querySelector('[data-testid="inbox-row-open"]');
  const tagId = rowOf(CHANNEL).querySelector('[data-testid="conversation-card-waiting-on-you"]')?.id ?? "";
  assert.equal((trigger?.getAttribute("aria-labelledby") ?? "").split(" ").includes(tagId), true);
});

test("the card ending takes the tag away at once, and the head's count down; at 0 the part goes", async () => {
  setServerFeatureFlagForTests(SERVER_ID, TO_ANSWER_LIST_FEATURE_FLAG_KEY, true);
  toAnswerItems = [card("q1", IN_DESIGN)];
  await renderInbox();
  assert.equal(tagIn(rowOf(CHANNEL), "conversation-card-waiting-on-you"), "Needs your answer");
  vi.useFakeTimers();
  act(() => applyToAnswerChanged({ serverId: SERVER_ID, messageId: "q1", change: "ended", state: "executed", byName: "Me" }));
  assert.equal(tagIn(rowOf(CHANNEL), "conversation-card-waiting-on-you"), null, "gone before the list's linger");
  assert.equal(headText().includes("to answer"), false, headText());
  assert.ok(screen.queryByTestId("inbox-header-count-toAnswer") === null);
  assert.equal(headText().includes("4 unread"), true, "the rest of the line stays");
  act(() => vi.advanceTimersByTime(TO_ANSWER_ENDED_LINGER_MS));
  assert.equal(useToAnswerStore.getState().items.length, 0);
});

test("x unread and x to answer choose their filters; the press is theirs", async () => {
  setServerFeatureFlagForTests(SERVER_ID, TO_ANSWER_LIST_FEATURE_FLAG_KEY, true);
  toAnswerItems = [card("q1", IN_DESIGN), card("q2", IN_THREAD)];
  await renderInbox();
  const toAnswer = screen.getByTestId("inbox-header-count-toAnswer");
  assert.equal(toAnswer.tagName, "BUTTON");
  assert.equal(toAnswer.textContent, "2 to answer");
  await act(async () => fireEvent.click(toAnswer));
  assert.equal(useToAnswerStore.getState().chosen, true, "To answer is the filter now");
  // Under To answer the head says the cards waiting; back to All and press x unread.
  await act(async () => fireEvent.click(screen.getByTestId("inbox-filter-clear")));
  const unread = screen.getByTestId("inbox-header-count-unread");
  assert.equal(unread.textContent, "4 unread");
  await act(async () => fireEvent.click(unread));
  assert.equal(useInboxStore.getState().filter, "unread");
  assert.equal(useToAnswerStore.getState().chosen, false);
});

test("flag off: the head is as before, with nothing to press, and no tag, though a list was once read", async () => {
  setServerFeatureFlagForTests(SERVER_ID, TO_ANSWER_LIST_FEATURE_FLAG_KEY, false);
  useToAnswerStore.setState({ serverId: SERVER_ID, items: [card("q1", IN_DESIGN)], count: 1, status: "loaded", ended: {} });
  await renderInbox();
  assert.equal(headText().includes("4 unread"), true, headText());
  assert.equal(headText().includes("in progress"), false, "the in-progress count is gone with the flag off too");
  assert.equal(headText().includes("to answer"), false);
  assert.ok(screen.queryByTestId("inbox-header-count-unread") === null);
  assert.equal(tagIn(rowOf(CHANNEL), "conversation-card-waiting-on-you"), null);
});

function seedList(items: ToAnswerItem[]) {
  useToAnswerStore.setState({ serverId: SERVER_ID, items, count: items.length, status: "loaded", ended: {} });
}

test("a thread's summary in the channel says how many of its cards wait on you", () => {
  render(
    <TestIntlProvider>
      <InlineThreadReplies
        replies={[{ messageId: "r1", senderType: "agent", senderId: "agent-1", senderName: "Lagoon", preview: "Which?", createdAt: "2026-12-08T09:00:00.000Z" }] as never}
        replyCount={6}
        unreadCount={0}
        hasDraft={false}
        waitingCount={2}
        onOpenThread={() => {}}
      />
    </TestIntlProvider>,
  );
  assert.equal(screen.getByTestId("inline-thread-replies-waiting-on-you").textContent, "2 need your answer");
});

test("the thread under a message is found by its parent message, or by its own id where it names none (a Joint channel's local thread)", () => {
  seedList([card("q2", IN_THREAD), card("q3", IN_THREAD), card("q5", IN_JOINT_THREAD)]);
  const seen: Record<string, number> = {};
  function Probe({ name, message, thread }: { name: string; message: string | null; thread?: string | null }) {
    seen[name] = useToAnswerWaitingInThreadOf(message, thread);
    return null;
  }
  render(
    <>
      <Probe name="root" message="msg-root" thread={null} />
      <Probe name="rootWithThread" message="msg-root" thread="thread-1" />
      <Probe name="joint" message="msg-joint-root" thread="joint-thread-local" />
      <Probe name="hidden" message={null} thread="joint-thread-local" />
      <Probe name="none" message="msg-other" thread="thread-other" />
    </>,
  );
  assert.deepEqual(seen, { root: 2, rootWithThread: 2, joint: 1, hidden: 0, none: 0 });
});

const TASK = { id: "task-7", messageId: "msg-task-anchor", conversationChannelId: "task-conv-7", channelId: "ch-release", taskNumber: 7, title: "Ship", status: "todo" } as Task;

test("a task's card (list, board, channel) carries the tag of its own conversation's cards; a pre-v2 task, its host thread's", () => {
  seedList([card("q3", IN_TASK), card("q6", IN_HOST_THREAD)]);
  const { unmount } = render(<TestIntlProvider><TaskReplyCount count={3} task={TASK} /></TestIntlProvider>);
  assert.equal(screen.getByTestId("message-task-chip-waiting-on-you").textContent, "Needs your answer");
  assert.equal(screen.getByTestId("message-task-chip-replies").textContent, "3");
  unmount();
  const preV2 = render(<TestIntlProvider locale="zh-cn"><TaskReplyCount count={0} task={{ ...TASK, messageId: "msg-host", conversationChannelId: null }} /></TestIntlProvider>);
  assert.equal(screen.getByTestId("message-task-chip-waiting-on-you").textContent, "待你回答", "shown even with no reply count");
  preV2.unmount();
  // A task with a conversation of its own never takes its host message's thread's cards.
  render(<TestIntlProvider><TaskReplyCount count={0} task={{ ...TASK, messageId: "msg-host", conversationChannelId: "task-conv-other" }} /></TestIntlProvider>);
  assert.ok(screen.queryByTestId("message-task-chip-waiting-on-you") === null);
});

test("a Joint channel (#triage:#800): the task's card matches by the canonical id the item names, the sidebar by the thread's local parent", () => {
  // As a participant Server sends them: the local face's id, its canonical id, and (a thread) its local parent and parent message.
  const jointTask = { id: "task-conv-local", type: "task", name: "task-7", parent: IN_DESIGN, canonicalId: "task-conv-canonical" };
  const jointThread = { id: "joint-thread-local", type: "thread", name: "thread-abc", parent: IN_DESIGN, parentMessageId: "msg-joint-root", canonicalId: "joint-thread-canonical" };
  seedList([card("q7", jointTask), card("q8", jointThread)]);
  const props = { selected: false, menuOpen: false, onSelect: () => {}, onContextMenu: () => {}, makeLongPress: () => ({}) as never };
  render(
    <TestIntlProvider>
      <TaskReplyCount count={0} task={{ ...TASK, conversationChannelId: "task-conv-canonical" }} />
      <ChannelRow channel={CHANNEL} {...props} />
    </TestIntlProvider>,
  );
  assert.equal(screen.getByTestId("message-task-chip-waiting-on-you").textContent, "Needs your answer");
  assert.equal(screen.getByTestId("sidebar-to-answer-marker").getAttribute("aria-label"), "2 need your answer");
});

test("the app shell reads the list only while the flag is on, and drops it when the flag goes off", async () => {
  const reads: string[] = [];
  Object.assign(api, { get: async (url: string) => {
    reads.push(url);
    return url === "/actions/to-answer" ? { data: { items: [card("q1", IN_DESIGN)], count: 1 }, headers: {} } : { data: {}, headers: {} };
  } });
  function Shell() {
    useToAnswerListLive(SERVER_ID);
    return null;
  }
  setServerFeatureFlagForTests(SERVER_ID, TO_ANSWER_LIST_FEATURE_FLAG_KEY, false);
  await act(async () => {
    render(<Shell />);
  });
  assert.equal(reads.includes("/actions/to-answer"), false, "off: nothing read");
  await act(async () => setServerFeatureFlagForTests(SERVER_ID, TO_ANSWER_LIST_FEATURE_FLAG_KEY, true));
  assert.equal(reads.filter((url) => url === "/actions/to-answer").length, 1);
  assert.equal(useToAnswerStore.getState().items.length, 1);
  await act(async () => setServerFeatureFlagForTests(SERVER_ID, TO_ANSWER_LIST_FEATURE_FLAG_KEY, false));
  assert.equal(useToAnswerStore.getState().status, "idle", "turned off: the list goes");
  assert.equal(useToAnswerStore.getState().items.length, 0);
});

test("the sidebar marks a channel with cards waiting in it or its threads and tasks: a square light, named", () => {
  seedList([card("q2", IN_THREAD), card("q4", IN_THREAD)]);
  const props = { selected: false, menuOpen: false, onSelect: () => {}, onContextMenu: () => {}, makeLongPress: () => ({}) as never };
  render(
    <TestIntlProvider>
      <ChannelRow channel={CHANNEL} {...props} />
      <ChannelRow channel={OTHER_CHANNEL} {...props} />
    </TestIntlProvider>,
  );
  const markers = screen.getAllByTestId("sidebar-to-answer-marker");
  assert.equal(markers.length, 1, "only design");
  assert.equal(markers[0]?.getAttribute("aria-label"), "2 need your answer");
  assert.equal(markers[0]?.getAttribute("role"), "img");
  act(() => resetToAnswerStore());
  assert.ok(screen.queryByTestId("sidebar-to-answer-marker") === null, "no list, no mark");
});
