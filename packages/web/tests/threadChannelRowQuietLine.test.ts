/**
 * #proj-raft-ui:#319 (raft-design raft-chat README, one rule for every row):
 * a line written quiet for people (`quietForPeople`: "task created" in the
 * source message's thread, "converted to a task" in its channel) is not
 * activity on a person's thread or channel row, as on their task row since
 * step 2c (taskRowQuietLine.test.ts). Arriving live (`thread:updated`,
 * `message:new`) it leaves the row's place, time, reply count, preview and
 * read state, sends no re-read, and does not bring back a row Done hid; a
 * quiet line that mentions the person does what a mention does; any other
 * message moves the row as before. Both paths: the legacy live patch
 * (inboxStore receiveThreadReply / receiveChannelMessage, socketBridge
 * threadUpdated) and the per-row position rule (the
 * shared activityLiveUnread's `moves`; flag inbox_row_position_v1 retired,
 * always on). These tests drive the position rule, and one joint thread row
 * the legacy live patch still keeps.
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
const { resetServerFeatureFlagsForTests } = await import("../src/store/serverFeatureFlags");
const { default: api } = await import("../src/api/client");

const SERVER = "server-quiet-rows";
const ME = "user-me";
const THREAD = "thread-1";
const CHANNEL = "channel-a";
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

type ThreadItem = Extract<InboxItem, { kind: "thread" }>;
type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

function threadRow(overrides: Record<string, unknown> = {}): ThreadItem {
  const base = {
    kind: "thread", threadChannelId: THREAD, parentMessageId: "parent-1", parentChannelId: CHANNEL, parentChannelName: "general",
    parentChannelType: "channel", parentMessagePreview: "can someone fix the login", parentMessageSenderType: "user", parentMessageSenderId: "user-2",
    latestActivityPreview: "on it", latestActivitySenderType: "user", latestActivitySenderId: "user-2",
    latestActivitySenderName: "alice", latestActivityMessageId: "reply-50", latestActivitySeq: "50",
    firstUnreadMessageId: "reply-50", firstMentionMessageId: null, replyCount: 1,
    lastActivityAt: "2026-11-25T09:00:00.000Z", lastReplyAt: "2026-11-25T09:00:00.000Z",
    unreadCount: 1, hasMention: false, isFollowing: true, taskNumber: null, taskStatus: null, taskClaimedByName: null,
    ...overrides,
  };
  return { doneFrontierSeq: base.latestActivitySeq, readStateLatestActivitySeq: base.latestActivitySeq, ...base } as unknown as ThreadItem;
}

function channelRow(overrides: Partial<ChannelItem> = {}): ChannelItem {
  const base = {
    kind: "channel", channelId: CHANNEL, channelName: "general", channelType: "channel",
    lastMessageId: "message-100", latestActivitySeq: "100", firstUnreadMessageId: "message-100", firstMentionMessageId: null,
    lastMessageAt: "2026-11-25T08:00:00.000Z", lastMessagePreview: "can someone fix the login", lastMessageSenderType: "user",
    lastMessageSenderId: "user-2", lastMessageSenderName: "alice", senderAvatarUrl: null, unreadCount: 1, hasMention: false,
    ...overrides,
  };
  return { doneFrontierSeq: base.latestActivitySeq, readStateLatestActivitySeq: base.latestActivitySeq, ...base } as ChannelItem;
}

/** A newer row above the row under test, so a move to the top shows. */
function newerRow(): ChannelItem {
  return channelRow({
    channelId: "channel-b", channelName: "random", lastMessageId: "message-b50", latestActivitySeq: "50",
    firstUnreadMessageId: null, lastMessageAt: "2026-11-25T10:00:00.000Z", lastMessagePreview: "b50", unreadCount: 0,
  });
}

function followed(): FollowedThread {
  return {
    threadChannelId: THREAD, parentMessageId: "parent-1", parentChannelId: CHANNEL,
    replyCount: 1, unreadCount: 1, hasMention: false, firstUnreadMessageId: "reply-50",
    lastReplyAt: "2026-11-25T09:00:00.000Z",
  } as unknown as FollowedThread;
}

/** A system line as the server writes it where task_lines_quiet_for_people_v0 is on. */
function quietLine(where: "thread" | "channel", overrides: Partial<Message> & Record<string, unknown> = {}): Message {
  const inThread = where === "thread";
  return {
    id: inThread ? "reply-51" : "message-101", channelId: inThread ? THREAD : CHANNEL, seq: inThread ? 51 : 101,
    content: inThread ? "Builder created #general:#7 from this message" : "Builder converted this message to #general:#7",
    senderType: "user", senderId: "system", senderName: "system", messageType: "system",
    systemSubtype: inThread ? "task.created_summary" : "task.converted_summary", causalActorType: "agent", causalActorId: "agent-1",
    countsUnread: true, quietForPeople: true, mentions: [], createdAt: "2026-11-25T11:00:00.000Z",
    conversationContext: inThread ? { channelType: "thread", parentMessageId: "parent-1", parentChannelId: CHANNEL } : { channelType: "channel" },
    ...overrides,
  } as unknown as Message;
}

function chat(where: "thread" | "channel"): Message {
  return quietLine(where, {
    content: "fixed, have a look", senderType: "agent", senderId: "agent-1", senderName: "Builder", messageType: "chat",
    systemSubtype: null, causalActorType: null, causalActorId: null, quietForPeople: false,
  });
}

const MENTION = { content: "Builder created #general:#7 for @me", mentions: [{ type: "user", id: ME, name: "me" }] };

let reads: Array<string | null> = [];

function serve(served: InboxItem[]) {
  api.get = (async (url: string, config?: { params?: { ids?: string } }) => {
    if (url !== "/channels/inbox") return { data: { threads: [] }, headers: {} };
    reads.push(config?.params?.ids ?? null);
    return {
      headers: {},
      data: { items: served.map((item) => ({ ...item, readState: { kind: "present", readStateVersion: 1, maxReadSeq: "0" } })), totalCount: served.length, totalUnreadCount: 0, activeUnreadCount: 0, hasMore: false },
    };
  }) as typeof api.get;
}

function reset(items: InboxItem[]) {
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetInPlaceDriftForTests();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never, serverEpoch: 1 } as never);
  useMessageStore.setState({ currentUserId: ME, currentChannelId: "channel-open", unreadCounts: {} });
  useThreadStore.setState({ followedThreads: [followed()] });
  useInboxStore.setState({
    items, groups: [], filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: items.length,
    totalUnreadCount: items.reduce((sum, item) => sum + item.unreadCount, 0),
    activeUnreadCount: items.reduce((sum, item) => sum + item.unreadCount, 0),
    hasAcceptedWindow: true, savedWindow: false,
  });
  reads = [];
  api.post = (async () => ({ data: {}, headers: {} })) as typeof api.post;
  serve(items);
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

function socketHandler(event: string) {
  const bindings = buildMainLayoutSocketBindings(
    { connected: true, emit() {}, on() {}, off() {}, onAny() {}, offAny() {}, disconnect() {}, connect() {} } as never,
    requestInboxBackgroundRefresh, async () => {}, () => {}, () => {},
  );
  const binding = bindings.find((item) => item.event === event);
  assert.ok(binding, event);
  return binding.handler as (payload: unknown) => void;
}

/** The reply's `thread:updated`: the thread's own summary (its reply count and last reply include every line). */
function threadUpdated(latestReply: Message) {
  socketHandler("thread:updated")({
    parentMessageId: "parent-1", threadChannelId: THREAD, replyCount: 2, lastReplyAt: latestReply.createdAt,
    participantIds: ["user-2"], latestReply,
  });
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(Math.max(INBOX_BACKGROUND_REFRESH_INTERVAL_MS, ROW_REREAD_DELAY_MS) * 2);
}

const items = () => useInboxStore.getState().items;
const thread = () => items().find((item): item is ThreadItem => item.kind === "thread" && item.threadChannelId === THREAD);
const channel = () => items().find((item): item is ChannelItem => item.kind === "channel" && item.channelId === CHANNEL);
const indexOf = (row: InboxItem | undefined) => (row ? items().indexOf(row) : -1);
const followedRow = () => useThreadStore.getState().followedThreads.find((t) => t.threadChannelId === THREAD)!;
/** What the person sees on a thread row: its time, reply count, preview and read state. */
const shownThread = (row: ThreadItem | undefined) => row && {
  preview: row.latestActivityPreview, messageId: row.latestActivityMessageId, seq: row.latestActivitySeq, replyCount: row.replyCount,
  lastActivityAt: row.lastActivityAt, lastReplyAt: row.lastReplyAt, unreadCount: row.unreadCount, hasMention: row.hasMention,
};
const shownChannel = (row: ChannelItem | undefined) => row && {
  preview: row.lastMessagePreview, messageId: row.lastMessageId, seq: row.latestActivitySeq,
  lastMessageAt: row.lastMessageAt, unreadCount: row.unreadCount, hasMention: row.hasMention,
};

test(`a quiet "task created" line leaves the person's thread row: place, time, reply count, preview and read state`, async () => {
  reset([newerRow(), threadRow()]);
  try {
    const before = shownThread(thread());
    threadUpdated(quietLine("thread"));
    assert.equal(indexOf(thread()), 1, "the row does not move to the top");
    assert.deepEqual(shownThread(thread()), before, "nor change its time, reply count, preview or read state");
    assert.equal(followedRow().lastReplyAt, "2026-11-25T09:00:00.000Z", "the followed thread's time stays");
    await settle();
    assert.deepEqual(reads, [], "nothing to re-read: the row is as the server keeps it");
    assert.equal(indexOf(thread()), 1);
    assert.deepEqual(shownThread(thread()), before);
  } finally { restore(); }
});

test(`a joint thread row (the legacy live patch's, not the position rule's): a quiet line leaves it too`, async () => {
  reset([newerRow(), threadRow({ parentChannelType: "joint" })]);
  try {
    const before = shownThread(thread());
    threadUpdated(quietLine("thread"));
    assert.equal(indexOf(thread()), 1, "the row does not move to the top");
    assert.deepEqual(shownThread(thread()), before, "nor change its time, reply count, preview or read state");
    assert.equal(followedRow().lastReplyAt, "2026-11-25T09:00:00.000Z", "the followed thread's time stays");
  } finally { restore(); }
});

test(`a quiet thread line that mentions the person moves the row and lights its @`, async () => {
  reset([newerRow(), threadRow()]);
  try {
    threadUpdated(quietLine("thread", MENTION));
    assert.equal(indexOf(thread()), 0, "it moves to the top");
    const row = thread()!;
    assert.equal(row.latestActivityMessageId, "reply-51");
    assert.equal(row.latestActivityPreview, MENTION.content);
    assert.equal(row.hasMention, true, "its @ lights");
    assert.equal(row.unreadCount, 1, "a quiet line does not count");
    assert.equal(followedRow().lastReplyAt, "2026-11-25T11:00:00.000Z");
  } finally { restore(); }
});

test(`an ordinary reply still moves the thread row`, async () => {
  reset([newerRow(), threadRow()]);
  try {
    threadUpdated(chat("thread"));
    assert.equal(indexOf(thread()), 0);
    assert.equal(thread()!.latestActivityPreview, "fixed, have a look");
    assert.equal(thread()!.lastActivityAt, "2026-11-25T11:00:00.000Z");
    assert.equal(thread()!.unreadCount, 2);
    assert.equal(followedRow().lastReplyAt, "2026-11-25T11:00:00.000Z");
  } finally { restore(); }
});

test(`a quiet "converted to a task" line leaves the person's channel row`, async () => {
  reset([newerRow(), channelRow()]);
  try {
    const before = shownChannel(channel());
    socketHandler("message:new")(quietLine("channel"));
    assert.equal(indexOf(channel()), 1, "the row does not move to the top");
    assert.deepEqual(shownChannel(channel()), before, "nor change its time, preview or read state");
    await settle();
    assert.deepEqual(reads, [], "nothing to re-read");
    assert.deepEqual(shownChannel(channel()), before);
  } finally { restore(); }
});

test(`a quiet channel line that mentions the person moves the row and lights its @`, async () => {
  reset([newerRow(), channelRow()]);
  try {
    socketHandler("message:new")(quietLine("channel", { ...MENTION, content: "Builder converted this message to #general:#7 for @me" }));
    assert.equal(indexOf(channel()), 0, "it moves to the top");
    assert.equal(channel()!.lastMessageId, "message-101");
    assert.equal(channel()!.hasMention, true);
    assert.equal(channel()!.unreadCount, 1, "a quiet line does not count");
  } finally { restore(); }
});

test(`an ordinary message still moves the channel row`, async () => {
  reset([newerRow(), channelRow()]);
  try {
    socketHandler("message:new")(chat("channel"));
    assert.equal(indexOf(channel()), 0);
    assert.equal(channel()!.lastMessagePreview, "fixed, have a look");
    assert.equal(channel()!.unreadCount, 2);
  } finally { restore(); }
});

test(`a quiet line does not bring back a channel row Done hid`, async () => {
  reset([newerRow()]);
  try {
    // The server keeps the row Done (#319: a quiet line clears no done_at but its mentioned people's).
    socketHandler("message:new")(quietLine("channel"));
    await settle();
    assert.equal(channel(), undefined);
    assert.deepEqual(reads, [], "nothing to re-read");
  } finally { restore(); }
});

test(`an older line without the field (or the flag off on the server) moves both rows as before`, async () => {
  reset([newerRow(), threadRow()]);
  try {
    threadUpdated(quietLine("thread", { quietForPeople: false }));
    assert.equal(indexOf(thread()), 0);
    assert.equal(thread()!.latestActivityMessageId, "reply-51");
  } finally { restore(); }
  reset([newerRow(), channelRow()]);
  try {
    socketHandler("message:new")(quietLine("channel", { quietForPeople: undefined }));
    assert.equal(indexOf(channel()), 0);
    assert.equal(channel()!.lastMessageId, "message-101");
  } finally { restore(); }
});
