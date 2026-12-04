/**
 * Step 2c (raft-design #1440, server slock #16828): a task lifecycle line
 * written quiet for people (`quietForPeople`: an agent claims the task, a
 * status move) is not activity on a person's task row. Arriving live
 * (`message:new`) it leaves the row's place, time, preview and read state, and
 * does not bring back a row Done hid; a quiet line that mentions the person
 * does what a mention does; any other message moves the row as before. Both
 * paths: the legacy live patch (inboxStore receiveThreadReply,
 * applyTaskConversationReply) and the per-row position rule
 * (inbox_row_position_v1, shared activityLiveUnread's `moves`).
 */
import assert from "node:assert/strict";
import type { InboxItem } from "../src/store/inboxStore";
import type { Message } from "../src/store/messageStore";
import type { FollowedThread } from "../src/store/threadStore";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true });

const { useInboxStore, requestInboxBackgroundRefresh, cancelInboxBackgroundRefresh, INBOX_BACKGROUND_REFRESH_INTERVAL_MS } = await import("../src/store/inboxStore");
const { resetInPlaceDriftForTests } = await import("../src/store/inboxInPlaceUnread");
const { ROW_REREAD_DELAY_MS, resetInboxRowPositionForTests } = await import("../src/store/inboxRowPosition");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { useThreadStore } = await import("../src/store/threadStore");
const { buildMainLayoutSocketBindings, __cancelFollowedThreadsRefreshForTests } = await import("../src/store/socketBridge");
const { INBOX_ROW_POSITION_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { default: api } = await import("../src/api/client");

const SERVER = "server-quiet";
const ME = "user-me";
const TASK_CONV = "task-conv-1";
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

type ThreadItem = Extract<InboxItem, { kind: "thread" }>;
type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

function taskRow(overrides: Partial<ThreadItem> = {}): ThreadItem {
  const base = {
    kind: "thread", conversationKind: "task", taskId: "task-1", taskTitle: "Ship it", taskNumber: 7,
    taskStatus: "todo", taskClaimedByName: null,
    threadChannelId: TASK_CONV, parentMessageId: "", parentChannelId: "channel-a", parentChannelName: "general",
    parentChannelType: "channel", parentMessagePreview: "", parentMessageSenderType: "user", parentMessageSenderId: "user-2",
    latestActivityPreview: "please look", latestActivitySenderType: "user", latestActivitySenderId: "user-2",
    latestActivitySenderName: "alice", latestActivityMessageId: "message-100", latestActivitySeq: "100",
    firstUnreadMessageId: "message-100", firstMentionMessageId: null, replyCount: 1,
    lastActivityAt: "2026-11-25T09:00:00.000Z", lastReplyAt: "2026-11-25T09:00:00.000Z",
    unreadCount: 1, hasMention: false, isFollowing: true,
    ...overrides,
  };
  return { doneFrontierSeq: base.latestActivitySeq, readStateLatestActivitySeq: base.latestActivitySeq, ...base } as unknown as ThreadItem;
}

/** A newer channel row above the task row, so a move to the top shows. */
function channelRow(): ChannelItem {
  return {
    kind: "channel", channelId: "channel-b", channelName: "random", channelType: "channel",
    lastMessageId: "message-b50", latestActivitySeq: "50", doneFrontierSeq: "50", readStateLatestActivitySeq: "50",
    firstUnreadMessageId: null, firstMentionMessageId: null, lastMessageAt: "2026-11-25T10:00:00.000Z",
    lastMessagePreview: "b50", lastMessageSenderType: "user", lastMessageSenderId: "user-2", lastMessageSenderName: "alice",
    senderAvatarUrl: null, unreadCount: 0, hasMention: false,
  } as ChannelItem;
}

function followed(): FollowedThread {
  return {
    threadChannelId: TASK_CONV, conversationKind: "task", taskId: "task-1", parentMessageId: "", parentChannelId: "channel-a",
    replyCount: 1, unreadCount: 1, hasMention: false, firstUnreadMessageId: "message-100",
    lastReplyAt: "2026-11-25T09:00:00.000Z",
  } as unknown as FollowedThread;
}

/** The claim line #16828 writes where the flag is on: counts_unread true, quiet for people. */
function claimLine(overrides: Partial<Message> & Record<string, unknown> = {}): Message {
  return {
    id: "message-101", channelId: TASK_CONV, seq: 101, content: "Agent took the task", senderType: "user", senderId: "system",
    senderName: "system", messageType: "system", systemSubtype: "task.lifecycle_thread", causalActorType: "agent", causalActorId: "agent-1",
    countsUnread: true, quietForPeople: true, mentions: [], createdAt: "2026-11-25T11:00:00.000Z",
    conversationContext: { channelType: "task", taskId: "task-1" },
    ...overrides,
  } as unknown as Message;
}

function chat(): Message {
  return {
    id: "message-101", channelId: TASK_CONV, seq: 101, content: "done, have a look", senderType: "agent", senderId: "agent-1",
    senderName: "Builder", messageType: "chat", createdAt: "2026-11-25T11:00:00.000Z",
    conversationContext: { channelType: "task", taskId: "task-1" },
  } as unknown as Message;
}

let served: InboxItem[] = [];
let reads: Array<string | null> = [];

function wire(item: InboxItem) {
  const row = item as ThreadItem | ChannelItem;
  const messageId = row.kind === "thread" ? row.latestActivityMessageId : row.lastMessageId;
  return { ...row, readState: { kind: "present", readStateVersion: 1, maxReadSeq: "0", latestActivity: { messageId, seq: row.readStateLatestActivitySeq } } };
}

function serve() {
  api.get = (async (url: string, config?: { params?: { ids?: string } }) => {
    if (url !== "/channels/inbox") return { data: { threads: [] }, headers: {} };
    const ids = config?.params?.ids ?? null;
    reads.push(ids);
    const items = ids
      ? served.filter((item) => ids.split(",").includes((item as ThreadItem).threadChannelId ?? (item as ChannelItem).channelId))
      : served;
    return {
      headers: {},
      data: { items: items.map(wire), totalCount: items.length, totalUnreadCount: 0, activeUnreadCount: 0, hasMore: false },
    };
  }) as typeof api.get;
}

function reset(items: InboxItem[], flagOn: boolean) {
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetInPlaceDriftForTests();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never, serverEpoch: 1 } as never);
  setServerFeatureFlagForTests(SERVER, INBOX_ROW_POSITION_FLAG_KEY, flagOn);
  useMessageStore.setState({ currentUserId: ME, currentChannelId: "channel-open", unreadCounts: {} });
  useThreadStore.setState({ followedThreads: [followed()] });
  useInboxStore.setState({
    items, groups: [], filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: items.length,
    totalUnreadCount: items.reduce((sum, item) => sum + item.unreadCount, 0),
    activeUnreadCount: items.reduce((sum, item) => sum + item.unreadCount, 0),
    hasAcceptedWindow: true, savedWindow: false,
  });
  served = [...items];
  reads = [];
  api.post = (async () => ({ data: {}, headers: {} })) as typeof api.post;
  serve();
  vi.useFakeTimers();
}

function restore() {
  api.get = originalGet;
  api.post = originalPost;
  __cancelFollowedThreadsRefreshForTests();
  vi.useRealTimers();
  cancelInboxBackgroundRefresh();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
}

function messageNew(message: Message) {
  const bindings = buildMainLayoutSocketBindings(
    { connected: true, emit() {}, on() {}, off() {}, onAny() {}, offAny() {}, disconnect() {}, connect() {} } as never,
    requestInboxBackgroundRefresh, async () => {}, () => {}, () => {},
  );
  const binding = bindings.find((item) => item.event === "message:new");
  assert.ok(binding);
  (binding.handler as (payload: unknown) => void)(message);
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(Math.max(INBOX_BACKGROUND_REFRESH_INTERVAL_MS, ROW_REREAD_DELAY_MS) * 2);
}

function listed(): ThreadItem | undefined {
  return useInboxStore.getState().items.find((item): item is ThreadItem => item.kind === "thread" && item.threadChannelId === TASK_CONV);
}

const indexOfTask = () => useInboxStore.getState().items.findIndex((item) => item.kind === "thread" && item.threadChannelId === TASK_CONV);
const followedRow = () => useThreadStore.getState().followedThreads.find((t) => t.threadChannelId === TASK_CONV)!;
/** What the person sees on the row: its place, time, preview and read state. */
const shown = (row: ThreadItem | undefined) => row && {
  preview: row.latestActivityPreview, messageId: row.latestActivityMessageId, seq: row.latestActivitySeq,
  lastActivityAt: row.lastActivityAt, lastReplyAt: row.lastReplyAt, unreadCount: row.unreadCount, hasMention: row.hasMention,
};

for (const flagOn of [false, true]) {
  const mode = flagOn ? "inbox_row_position_v1 on" : "flag off (legacy live patch)";

  test(`${mode}: a quiet claim line leaves the person's task row: place, time, preview and read state`, async () => {
    reset([channelRow(), taskRow()], flagOn);
    try {
      const before = shown(listed());
      messageNew(claimLine());
      assert.equal(indexOfTask(), 1, "the row does not move to the top");
      assert.deepEqual(shown(listed()), before, "nor change its time, preview or read state");
      assert.equal(followedRow().lastReplyAt, "2026-11-25T09:00:00.000Z", "the followed conversation's time stays");
      assert.equal(followedRow().unreadCount, 1);
      await settle();
      assert.deepEqual(reads, [], "nothing to re-read: the row is as the server keeps it");
      assert.equal(indexOfTask(), 1);
      assert.deepEqual(shown(listed()), before);
    } finally { restore(); }
  });

  test(`${mode}: a quiet line that mentions the person does what a mention does`, async () => {
    reset([channelRow(), taskRow()], flagOn);
    try {
      messageNew(claimLine({ content: "Agent took the task from @me", mentions: [{ type: "user", id: ME, name: "me" }] }));
      assert.equal(indexOfTask(), 0, "it moves to the top");
      const row = listed()!;
      assert.equal(row.latestActivityMessageId, "message-101");
      assert.equal(row.hasMention, true, "its @ lights");
      assert.equal(row.unreadCount, 1, "a lifecycle line does not count on a task row");
      assert.equal(followedRow().lastReplyAt, "2026-11-25T11:00:00.000Z");
      assert.equal(followedRow().hasMention, true);
    } finally { restore(); }
  });

  test(`${mode}: a chat message still moves the task row`, async () => {
    reset([channelRow(), taskRow()], flagOn);
    try {
      messageNew(chat());
      assert.equal(indexOfTask(), 0);
      assert.equal(listed()!.latestActivityPreview, "done, have a look");
      assert.equal(listed()!.lastActivityAt, "2026-11-25T11:00:00.000Z");
      assert.equal(followedRow().lastReplyAt, "2026-11-25T11:00:00.000Z");
    } finally { restore(); }
  });

  test(`${mode}: an older line without the field (or the flag off on the server) moves the row as before`, async () => {
    reset([channelRow(), taskRow()], flagOn);
    try {
      messageNew(claimLine({ quietForPeople: false }));
      assert.equal(indexOfTask(), 0);
      assert.equal(listed()!.latestActivityMessageId, "message-101");
      assert.equal(followedRow().lastReplyAt, "2026-11-25T11:00:00.000Z");
    } finally { restore(); }
  });

  test(`${mode}: a quiet line does not bring back a task row Done hid`, async () => {
    reset([channelRow()], flagOn);
    try {
      // The server keeps the row Done (#16828: a quiet line clears no follower's done_at).
      messageNew(claimLine());
      await settle();
      assert.equal(listed(), undefined);
      assert.equal(useInboxStore.getState().items.length, 1);
    } finally { restore(); }
  });
}
