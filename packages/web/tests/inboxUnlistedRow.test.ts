/**
 * #triage:#618: a live message whose Activity row is not listed
 * (`not_listed`) asks for that row alone (`?ids=`, trigger `message_new`) and
 * inserts it from the answer instead of re-reading the whole list; a repeat
 * (`repeat`: the row already shows the message) reads nothing. Flag off, a
 * list not settled, a hold, or a row that cannot be inserted re-read the list
 * as before, with the refusal.
 */
import assert from "node:assert/strict";
import type { InboxItem } from "../src/store/inboxStore";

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
const { ROW_INSERT_RETRIES, ROW_REREAD_DELAY_MS, resetInboxRowPositionForTests } = await import("../src/store/inboxRowPosition");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { useChannelStore } = await import("../src/store/channelStore");
const { buildMainLayoutSocketBindings } = await import("../src/store/socketBridge");
const { INBOX_ROW_POSITION_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { setScopeMarkedUnread } = await import("../src/store/markedUnreadStore");
const { noteUncertainFacet } = await import("../src/store/inboxRowInsert");
const { askUnlistedRow } = await import("../src/store/inboxUnlistedRow");
const { default: api } = await import("../src/api/client");

const SERVER = "server-618";
type Message = import("../src/store/messageStore").Message;
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

function row(overrides: Partial<ChannelItem> = {}): ChannelItem {
  return {
    kind: "channel", channelId: "channel-older", channelName: "random", channelType: "channel",
    lastMessageId: "message-0", latestActivitySeq: "40", doneFrontierSeq: "40", readStateLatestActivitySeq: "40",
    firstUnreadMessageId: null, firstMentionMessageId: null, lastMessageAt: "2026-11-11T09:00:00.000Z",
    lastMessagePreview: "older", lastMessageSenderType: "user", lastMessageSenderId: "user-2", lastMessageSenderName: "alice",
    senderAvatarUrl: null, unreadCount: 0, hasMention: false, ...overrides,
  } as ChannelItem;
}

const GROUPS = [{ channelId: "channel-older", channelName: "random", channelType: "channel" as const, count: 1, lastActivityAt: "2026-11-11T09:00:00.000Z" }];

let served: InboxItem[] = [];
let reads: Array<{ ids: string | null; reason: unknown; trigger: unknown; refused: unknown; detail: unknown }> = [];

function serve() {
  api.get = (async (url: string, config?: { params?: { ids?: string }; headers?: Record<string, string> }) => {
    if (url !== "/channels/inbox") return { data: {}, headers: {} };
    const ids = config?.params?.ids ?? null;
    const headers = config?.headers ?? {};
    reads.push({ ids, reason: headers["X-Raft-Fetch-Reason"], trigger: headers["X-Raft-Fetch-Trigger"], refused: headers["X-Raft-Fetch-Refused"], detail: headers["X-Raft-Fetch-Refused-Detail"] });
    const wanted = ids ? new Set(ids.split(",")) : null;
    const items = served.filter((item) => !wanted || wanted.has(item.kind === "thread" ? item.threadChannelId : (item as ChannelItem).channelId));
    return {
      headers: {},
      data: {
        items: items.map((item) => ({
          ...item,
          readState: { kind: "present", readStateVersion: 1, maxReadSeq: "0", latestActivity: { messageId: item.kind === "thread" ? item.latestActivityMessageId : (item as ChannelItem).lastMessageId, seq: (item as ChannelItem).readStateLatestActivitySeq } },
        })),
        ...(ids ? {} : { totalCount: items.length, totalUnreadCount: items.reduce((sum, item) => sum + item.unreadCount, 0), activeUnreadCount: items.reduce((sum, item) => sum + item.unreadCount, 0), hasMore: false }),
      },
    };
  }) as typeof api.get;
}

function reset(opts: { flagOn?: boolean; inbox?: Record<string, unknown> } = {}) {
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetInPlaceDriftForTests();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never, serverEpoch: 1 } as never);
  setServerFeatureFlagForTests(SERVER, INBOX_ROW_POSITION_FLAG_KEY, opts.flagOn ?? true);
  useMessageStore.setState({ currentUserId: "user-me", currentChannelId: "channel-open", unreadCounts: {} });
  useChannelStore.setState({ channels: [] as never, dmChannels: [] });
  useInboxStore.setState({
    items: [row()], groups: GROUPS, filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: 1, allCount: 1,
    totalUnreadCount: 0, activeUnreadCount: 0, hasAcceptedWindow: true, savedWindow: false,
    ...opts.inbox,
  });
  served = [];
  reads = [];
  api.post = (async () => ({ data: {}, headers: {} })) as typeof api.post;
  serve();
  vi.useFakeTimers();
}

function restore() {
  api.get = originalGet;
  api.post = originalPost;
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

/** A new message in #general (not listed: the list shows only #random). */
function message(overrides: Partial<Message> = {}): Message {
  return {
    id: "general-message-1", channelId: "channel-general", seq: 12, content: "hello", senderType: "user", senderId: "user-3", senderName: "bob",
    createdAt: "2026-11-11T10:00:00.000Z", conversationContext: { channelType: "channel" }, ...overrides,
  } as Message;
}

const generalRow = (overrides: Partial<ChannelItem> = {}) => row({
  channelId: "channel-general", channelName: "general", lastMessageId: "general-message-1", latestActivitySeq: "12", doneFrontierSeq: "12",
  readStateLatestActivitySeq: "12", lastMessageAt: "2026-11-11T10:00:00.000Z", lastMessagePreview: "hello", lastMessageSenderId: "user-3",
  lastMessageSenderName: "bob", unreadCount: 1, firstUnreadMessageId: "general-message-1", ...overrides,
});

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(Math.max(INBOX_BACKGROUND_REFRESH_INTERVAL_MS, ROW_REREAD_DELAY_MS) * 4);
}

const listReads = () => reads.filter((read) => read.ids === null);
const rowReads = () => reads.filter((read) => read.ids !== null);
const keys = () => useInboxStore.getState().items.map((item) => item.kind === "thread" ? item.threadChannelId : (item as ChannelItem).channelId);
const messageNew = (msg: Message = message()) => socketHandler("message:new")(msg);

test("a message whose row is not listed: that row alone is read and inserted, no list read", async () => {
  reset();
  try {
    served = [generalRow(), row()];
    messageNew();
    await settle();
    assert.deepEqual(listReads(), [], "no full Activity reload");
    assert.deepEqual(rowReads().map(({ ids, reason, trigger }) => ({ ids, reason, trigger })), [{ ids: "channel-general", reason: "position_reread", trigger: "message_new" }]);
    assert.deepEqual(keys(), ["channel-general", "channel-older"]);
    const state = useInboxStore.getState();
    assert.equal(state.totalUnreadCount, 1);
    assert.equal(state.totalCount, 2);
  } finally { restore(); }
});

test("more rows follow, its facet listed with all its rows loaded: new to the list, inserted", async () => {
  reset({ inbox: { hasMore: true, groups: [...GROUPS, { channelId: "channel-general", channelName: "general", channelType: "channel", count: 0, lastActivityAt: "2026-11-01T00:00:00.000Z" }] } });
  try {
    served = [generalRow(), row()];
    messageNew();
    await settle();
    assert.deepEqual(listReads(), []);
    assert.deepEqual(keys(), ["channel-general", "channel-older"]);
    assert.equal(useInboxStore.getState().groups.find((group) => group.channelId === "channel-general")!.count, 1);
  } finally { restore(); }
});

test("more rows follow, its facet has rows not loaded: the list is re-read (not_listed, row_loaded)", async () => {
  reset({ inbox: { hasMore: true, groups: [...GROUPS, { channelId: "channel-general", channelName: "general", channelType: "channel", count: 1, lastActivityAt: "2026-11-01T00:00:00.000Z" }] } });
  try {
    served = [generalRow(), row()];
    messageNew();
    await settle();
    assert.deepEqual(listReads().map(({ trigger, refused, detail }) => ({ trigger, refused, detail })), [{ trigger: "message_new", refused: "not_listed", detail: "row_loaded" }]);
  } finally { restore(); }
});

test("an answer without the row: asked again for the view's lag, then nothing", async () => {
  reset();
  try {
    served = [row()];
    messageNew();
    await settle();
    assert.equal(rowReads().length, 1 + ROW_INSERT_RETRIES);
    assert.deepEqual(listReads(), []);
    assert.deepEqual(keys(), ["channel-older"]);
  } finally { restore(); }
});

test("a thread reply's message:new not listed: its row is asked for once (no retry: thread:updated decides the thread)", async () => {
  reset();
  try {
    messageNew(message({ id: "reply-1", channelId: "thread-618", conversationContext: { channelType: "thread", parentMessageId: "parent-1", parentChannelId: "channel-older", parentChannelType: "channel" } }));
    await settle();
    assert.deepEqual(rowReads().map((read) => read.ids), ["thread-618"]);
    assert.deepEqual(listReads(), []);
  } finally { restore(); }
});

// Flag on, a listed row's repeat is the per-row rule's (receiveLiveByPosition) before any refusal.
for (const flagOn of [false]) {
  test(`a repeat (the row already shows the message), flag ${flagOn ? "on" : "off"}: nothing is read`, async () => {
    const thread = {
      kind: "thread", threadChannelId: "thread-618", parentMessageId: "parent-1", parentChannelId: "channel-older", parentChannelName: "random",
      parentChannelType: "channel", parentMessagePreview: "parent", parentMessageSenderType: "user", parentMessageSenderId: "user-2",
      latestActivityPreview: "reply", latestActivitySenderType: "user", latestActivitySenderId: "user-3", latestActivitySenderName: "bob",
      latestActivityMessageId: "reply-1", latestActivitySeq: "51", doneFrontierSeq: "51", readStateLatestActivitySeq: "51", replyCount: 1,
      lastActivityAt: "2026-11-11T10:00:00.000Z", lastReplyAt: "2026-11-11T10:00:00.000Z", unreadCount: 1, hasMention: false,
      firstUnreadMessageId: "reply-1", firstMentionMessageId: null, taskNumber: null, taskStatus: null, taskClaimedByName: null, isFollowing: true,
    } as unknown as InboxItem;
    reset({ flagOn, inbox: { items: [thread, row()], totalCount: 2, allCount: 2, totalUnreadCount: 1, activeUnreadCount: 1 } });
    try {
      messageNew(message({ id: "reply-1", channelId: "thread-618", seq: 51, conversationContext: { channelType: "thread", parentMessageId: "parent-1", parentChannelId: "channel-older", parentChannelType: "channel" } }));
      await settle();
      assert.deepEqual(reads, []);
      assert.equal(useInboxStore.getState().items[0]!.unreadCount, 1, "counted once");
    } finally { restore(); }
  });
}

for (const [name, setUp, detail] of [
  ["flag off", () => reset({ flagOn: false }), undefined],
  ["a filter on (not the plain All list)", () => reset({ inbox: { filter: "unread" } }), undefined],
  ["a read hold on the row (Mark as Unread)", () => { reset(); setScopeMarkedUnread("channel-general", true); }, undefined],
  ["a joint conversation", () => reset(), undefined],
] as const) {
  test(`keeps the list re-read (message_new, not_listed): ${name}`, async () => {
    setUp();
    try {
      served = [generalRow(), row()];
      messageNew(name === "a joint conversation" ? message({ conversationContext: { channelType: "joint" } }) : message());
      await settle();
      assert.deepEqual(rowReads(), []);
      assert.equal(listReads()[0]?.trigger, "message_new");
      assert.equal(listReads()[0]?.refused, "not_listed");
      assert.equal(listReads()[0]?.detail, detail);
    } finally { restore(); }
  });
}

test("a row that sorts below the loaded window with more rows to follow: the list is re-read (not_listed, below_window)", async () => {
  reset({ inbox: { hasMore: true, items: [row({ lastMessageAt: "2026-11-11T11:00:00.000Z" })] } });
  try {
    served = [generalRow(), row()];
    messageNew();
    await settle();
    assert.deepEqual(listReads().map(({ trigger, refused, detail }) => ({ trigger, refused, detail })), [{ trigger: "message_new", refused: "not_listed", detail: "below_window" }]);
    assert.equal(rowReads().length, 1, "the row read, whose row could not go in");
  } finally { restore(); }
});

test("a thread the frame put in uncounted (its facet's count may be short): the facet is taken as having rows past the window", async () => {
  const thread = {
    kind: "thread", threadChannelId: "thread-uncounted", parentMessageId: "parent-9", parentChannelId: "channel-general", parentChannelName: "general",
    parentChannelType: "channel", latestActivityMessageId: "reply-9", latestActivitySeq: "9", lastActivityAt: "2026-11-11T11:00:00.000Z",
    lastReplyAt: "2026-11-11T11:00:00.000Z", replyCount: 1, unreadCount: 1, hasMention: false, isFollowing: true,
  } as unknown as InboxItem;
  // Count 1 and one row loaded, but that row was inserted uncounted: the channel's own row may still be past the window.
  reset({ inbox: { hasMore: true, items: [thread, row()], groups: [...GROUPS, { channelId: "channel-general", channelName: "general", channelType: "channel", count: 1, lastActivityAt: "2026-11-11T11:00:00.000Z" }] } });
  try {
    noteUncertainFacet("channel-general");
    served = [generalRow(), row()];
    messageNew();
    await settle();
    assert.deepEqual(listReads().map(({ trigger, refused, detail }) => ({ trigger, refused, detail })), [{ trigger: "message_new", refused: "not_listed", detail: "row_loaded" }]);
  } finally { restore(); }
});

test("a repeat that counted again (repeat_counted) keeps its read; a plain repeat reads nothing", () => {
  reset({ flagOn: false });
  try {
    assert.equal(askUnlistedRow(message(), "message_new", { skipped: false, refused: "repeat" }), true);
    assert.equal(askUnlistedRow(message(), "message_new", { skipped: false, refused: "repeat_counted" }), false);
  } finally { restore(); }
});

test("a joint row in the answer is not inserted (row_joint)", async () => {
  reset();
  try {
    served = [generalRow({ channelType: "joint" } as Partial<ChannelItem>), row()];
    messageNew();
    await settle();
    assert.deepEqual(listReads().map(({ trigger, refused, detail }) => ({ trigger, refused, detail })), [{ trigger: "message_new", refused: "not_listed", detail: "row_joint" }]);
  } finally { restore(); }
});
