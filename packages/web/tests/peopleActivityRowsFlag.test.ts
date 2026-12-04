/**
 * #proj-raft-ui:#324: web reads people_activity_rows_v0 (#321) for the
 * reader's server and passes it to the shared rule on both live paths: the
 * legacy live patch (quietLine.ts quietLineLeavesRow: inboxStore
 * receiveThreadReply / receiveChannelMessage, socketBridge threadUpdated) and
 * the per-row position rule (inbox_row_position_v1, rowPositionVerdict's
 * activityLiveUnread). With it on, a line that is not activity for the person
 * (history-only, agents-only, a noise subtype) leaves their thread and
 * channel rows' place, time, preview and read state, sends no re-read and
 * does not bring back a Done row; one that personally mentions them still
 * moves the row. Off: those lines move the rows, as before (#17075).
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
const { PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY } = await import("@botiverse/raft-shared");
const { default: api } = await import("../src/api/client");

const SERVER = "server-people-rows";
const ME = "user-me";
const THREAD = "thread-1";
const CHANNEL = "channel-a";
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

type ThreadItem = Extract<InboxItem, { kind: "thread" }>;
type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

function threadRow(): ThreadItem {
  const base = {
    kind: "thread", threadChannelId: THREAD, parentMessageId: "parent-1", parentChannelId: CHANNEL, parentChannelName: "general",
    parentChannelType: "channel", parentMessagePreview: "can someone fix the login", parentMessageSenderType: "user", parentMessageSenderId: "user-2",
    latestActivityPreview: "on it", latestActivitySenderType: "user", latestActivitySenderId: "user-2",
    latestActivitySenderName: "alice", latestActivityMessageId: "reply-50", latestActivitySeq: "50",
    firstUnreadMessageId: "reply-50", firstMentionMessageId: null, replyCount: 1,
    lastActivityAt: "2026-11-25T09:00:00.000Z", lastReplyAt: "2026-11-25T09:00:00.000Z",
    unreadCount: 1, hasMention: false, isFollowing: true, taskNumber: null, taskStatus: null, taskClaimedByName: null,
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

/** A system line that is not activity for people (#321): history-only, agents-only or a noise subtype. */
type Kind = "history-only" | "agents-only" | "noise";
const SUBTYPE: Record<Kind, { systemSubtype: string; countsUnread: boolean }> = {
  "history-only": { systemSubtype: "channel.rename", countsUnread: false },
  "agents-only": { systemSubtype: "agent.server_role_hint", countsUnread: true },
  noise: { systemSubtype: "channel.self_unfollow_thread", countsUnread: true },
};

function systemLine(where: "thread" | "channel", kind: Kind, overrides: Partial<Message> & Record<string, unknown> = {}): Message {
  const inThread = where === "thread";
  return {
    id: inThread ? "reply-51" : "message-101", channelId: inThread ? THREAD : CHANNEL, seq: inThread ? 51 : 101,
    content: `a ${kind} line`, senderType: "user", senderId: "system", senderName: "system", messageType: "system",
    ...SUBTYPE[kind], causalActorType: "user", causalActorId: "user-2", quietForPeople: false, mentions: [],
    createdAt: "2026-11-25T11:00:00.000Z",
    conversationContext: inThread ? { channelType: "thread", parentMessageId: "parent-1", parentChannelId: CHANNEL } : { channelType: "channel" },
    ...overrides,
  } as unknown as Message;
}

const MENTION = { content: "a line for @me", mentions: [{ type: "user", id: ME, name: "me" }] };
const KINDS: Kind[] = ["history-only", "agents-only", "noise"];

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

function reset(items: InboxItem[], flagOn: boolean, peopleRows: boolean) {
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetInPlaceDriftForTests();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never, serverEpoch: 1 } as never);
  setServerFeatureFlagForTests(SERVER, INBOX_ROW_POSITION_FLAG_KEY, flagOn);
  setServerFeatureFlagForTests(SERVER, PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY, peopleRows);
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

for (const flagOn of [false, true]) {
  const mode = flagOn ? "inbox_row_position_v1 on" : "flag off (legacy live patch)";

  for (const kind of KINDS) {
    test(`${mode}, people_activity_rows_v0 on: a ${kind} line leaves the person's thread row`, async () => {
      reset([newerRow(), threadRow()], flagOn, true);
      try {
        const before = shownThread(thread());
        threadUpdated(systemLine("thread", kind));
        assert.equal(indexOf(thread()), 1, "the row does not move to the top");
        assert.deepEqual(shownThread(thread()), before, "nor change its time, reply count, preview or read state");
        assert.equal(followedRow().lastReplyAt, "2026-11-25T09:00:00.000Z", "the followed thread's time stays");
        await settle();
        assert.deepEqual(reads, [], "nothing to re-read: the row is as the server keeps it");
        assert.deepEqual(shownThread(thread()), before);
      } finally { restore(); }
    });

    test(`${mode}, people_activity_rows_v0 off: a ${kind} line moves the thread row, as before`, async () => {
      reset([newerRow(), threadRow()], flagOn, false);
      try {
        threadUpdated(systemLine("thread", kind));
        assert.equal(indexOf(thread()), 0, "it moves to the top");
        assert.equal(thread()!.latestActivityMessageId, "reply-51");
        assert.equal(thread()!.lastActivityAt, "2026-11-25T11:00:00.000Z");
        assert.equal(followedRow().lastReplyAt, "2026-11-25T11:00:00.000Z");
      } finally { restore(); }
    });

    test(`${mode}, people_activity_rows_v0 on: a ${kind} line leaves the person's channel row`, async () => {
      reset([newerRow(), channelRow()], flagOn, true);
      try {
        const before = shownChannel(channel());
        socketHandler("message:new")(systemLine("channel", kind));
        assert.equal(indexOf(channel()), 1, "the row does not move to the top");
        assert.deepEqual(shownChannel(channel()), before, "nor change its time, preview or read state");
        await settle();
        assert.deepEqual(reads, [], "nothing to re-read");
        assert.deepEqual(shownChannel(channel()), before);
      } finally { restore(); }
    });

    test(`${mode}, people_activity_rows_v0 off: a ${kind} line moves the channel row, as before`, async () => {
      reset([newerRow(), channelRow()], flagOn, false);
      try {
        socketHandler("message:new")(systemLine("channel", kind));
        assert.equal(indexOf(channel()), 0, "it moves to the top");
        assert.equal(channel()!.lastMessageId, "message-101");
        assert.equal(channel()!.lastMessageAt, "2026-11-25T11:00:00.000Z");
      } finally { restore(); }
    });
  }

  test(`${mode}, people_activity_rows_v0 on: a noise line that mentions the person still moves both rows`, async () => {
    reset([newerRow(), threadRow()], flagOn, true);
    try {
      threadUpdated(systemLine("thread", "noise", MENTION));
      assert.equal(indexOf(thread()), 0, "it moves to the top");
      assert.equal(thread()!.latestActivityMessageId, "reply-51");
      assert.equal(thread()!.latestActivityPreview, MENTION.content);
      assert.equal(followedRow().lastReplyAt, "2026-11-25T11:00:00.000Z");
    } finally { restore(); }
    reset([newerRow(), channelRow()], flagOn, true);
    try {
      socketHandler("message:new")(systemLine("channel", "noise", MENTION));
      assert.equal(indexOf(channel()), 0, "it moves to the top");
      assert.equal(channel()!.lastMessageId, "message-101");
      assert.equal(channel()!.lastMessagePreview, MENTION.content);
    } finally { restore(); }
  });

  test(`${mode}, people_activity_rows_v0 on: a history-only line does not bring back a channel row Done hid`, async () => {
    reset([newerRow()], flagOn, true);
    try {
      socketHandler("message:new")(systemLine("channel", "history-only"));
      await settle();
      assert.equal(channel(), undefined);
      assert.deepEqual(reads, [], "nothing to re-read");
    } finally { restore(); }
  });
}
