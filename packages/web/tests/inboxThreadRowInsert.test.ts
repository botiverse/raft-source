/**
 * #244 (formerly flag inbox_row_position_v1): a `thread:updated` for a followed thread the
 * loaded Activity list does not show inserts the row the frame and the
 * followed-thread entry carry, placed by time as the position rule places a
 * kept row, with no list read; the next list answer judges it
 * (`inbox.inplace.reread=inserted`). Anything it cannot decide re-reads the
 * list as before (`X-Raft-Fetch-Refused: not_listed`).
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

const { useInboxStore, requestInboxBackgroundRefresh, cancelInboxBackgroundRefresh, resetInboxLocalReadSuppressionsForTests, INBOX_BACKGROUND_REFRESH_INTERVAL_MS } = await import("../src/store/inboxStore");
const { resetInPlaceDriftForTests } = await import("../src/store/inboxInPlaceUnread");
const { ROW_INSERT_RETRIES, ROW_REREAD_DELAY_MS, inboxRowRereadsForTests, resetInboxRowPositionForTests } = await import("../src/store/inboxRowPosition");
const { buildInsertedThreadRow, insertedRowIndex } = await import("../src/store/inboxInsertedThreadRow");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { setScopeMarkedUnread } = await import("../src/store/markedUnreadStore");
const { consumeReadStateUpdate } = await import("../src/store/readStateSync");
const { liveActivityUnread } = await import("../src/store/inboxInPlaceUnread");
const { setCurrentPrincipalId } = await import("../src/store/principalRuntime");
const { useServerStore } = await import("../src/store/serverStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { useChannelStore } = await import("../src/store/channelStore");
const { useThreadStore } = await import("../src/store/threadStore");
const { buildMainLayoutSocketBindings } = await import("../src/store/socketBridge");
const { resetServerFeatureFlagsForTests } = await import("../src/store/serverFeatureFlags");
const { __setStateTransitionEmitterForTest } = await import("../src/utils/stateTransitionTrace");
const { default: api } = await import("../src/api/client");

const SERVER = "server-244";
const ME = "user-me";
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;
type ThreadItem = Extract<InboxItem, { kind: "thread" }>;

function otherRow(overrides: Partial<ChannelItem> = {}): ChannelItem {
  return {
    kind: "channel", channelId: "channel-older", channelName: "random", channelType: "channel",
    lastMessageId: "message-0", latestActivitySeq: "40", doneFrontierSeq: "40", readStateLatestActivitySeq: "40",
    firstUnreadMessageId: null, firstMentionMessageId: null, lastMessageAt: "2026-11-11T09:00:00.000Z",
    lastMessagePreview: "older", lastMessageSenderType: "user", lastMessageSenderId: "user-2", lastMessageSenderName: "alice",
    senderAvatarUrl: null, unreadCount: 0, hasMention: false, ...overrides,
  } as ChannelItem;
}

const GROUPS = [
  { channelId: "channel-older", channelName: "random", channelType: "channel" as const, count: 1, lastActivityAt: "2026-11-11T09:00:00.000Z" },
];

function followedEntry(overrides: Partial<FollowedThread> = {}): FollowedThread {
  return {
    threadChannelId: "thread-244", parentMessageId: "parent-1", parentChannelId: "channel-244", parentChannelName: "general",
    parentChannelType: "channel", parentMessagePreview: "parent", parentMessageSenderType: "user", parentMessageSenderId: "user-2",
    parentInHistory: true, repliesInHistory: true, latestActivitySeq: "50", replyCount: 1, lastReplyAt: "2026-11-11T08:00:00.000Z",
    unreadCount: 1, hasMention: false, firstUnreadMessageId: "reply-1", taskNumber: null, taskStatus: null, taskClaimedByName: null,
    ...overrides,
  };
}

function reply(overrides: Partial<Message> = {}): Message {
  return {
    id: "reply-2", channelId: "thread-244", seq: 51, content: "another reply", senderType: "user", senderId: "user-3", senderName: "bob",
    createdAt: "2026-11-11T10:00:05.000Z",
    conversationContext: { channelType: "thread", parentMessageId: "parent-1", parentChannelId: "channel-244", parentChannelType: "channel" },
    ...overrides,
  } as Message;
}

/** The thread row as the server serves it once it has reply-2 (unread: reply-1 and reply-2). */
function servedThread(overrides: Partial<ThreadItem> = {}): ThreadItem {
  return {
    kind: "thread", threadChannelId: "thread-244", parentMessageId: "parent-1", parentChannelId: "channel-244",
    parentChannelName: "general", parentChannelType: "channel", parentMessagePreview: "parent", parentMessageSenderType: "user",
    parentMessageSenderId: "user-2", latestActivityPreview: "another reply", latestActivitySenderType: "user",
    latestActivitySenderId: "user-3", latestActivitySenderName: "bob", latestActivityMessageId: "reply-2",
    latestActivitySeq: "51", doneFrontierSeq: "51", readStateLatestActivitySeq: "51", replyCount: 2,
    lastActivityAt: "2026-11-11T10:00:05.000Z", lastReplyAt: "2026-11-11T10:00:05.000Z", unreadCount: 2, hasMention: false,
    firstUnreadMessageId: "reply-1", firstMentionMessageId: null, taskNumber: null, taskStatus: null, taskClaimedByName: null,
    isFollowing: true, ...overrides,
  } as unknown as ThreadItem;
}

let served: InboxItem[] = [];
/** A list answer's totals and paging, over the ones computed from `served`. */
let servedList: Record<string, unknown> = {};
let reads: Array<{ ids: string | null; reason: unknown; trigger: unknown; refused: unknown }> = [];
/** Each list read's X-Raft-Fetch-Refused-Detail, in order: why the row was not inserted. */
let listReadDetails: unknown[] = [];
type Trace = { event: string; outcome: string; detail: string; attrs: Record<string, unknown> };
let traces: Trace[] = [];

function serve() {
  api.get = (async (url: string, config?: { params?: { ids?: string }; headers?: Record<string, string> }) => {
    if (url !== "/channels/inbox") return { data: {}, headers: {} };
    const ids = config?.params?.ids ?? null;
    reads.push({ ids, reason: config?.headers?.["X-Raft-Fetch-Reason"], trigger: config?.headers?.["X-Raft-Fetch-Trigger"], refused: config?.headers?.["X-Raft-Fetch-Refused"] });
    if (ids === null) listReadDetails.push(config?.headers?.["X-Raft-Fetch-Refused-Detail"]);
    const wanted = ids ? new Set(ids.split(",")) : null;
    const items = served.filter((item) => !wanted || wanted.has(item.kind === "thread" ? item.threadChannelId : (item as ChannelItem).channelId));
    return {
      headers: {},
      data: {
        items: items.map((item) => ({
          ...item,
          readState: {
            kind: "present", readStateVersion: 1, maxReadSeq: "0",
            latestActivity: { messageId: item.kind === "thread" ? item.latestActivityMessageId : (item as ChannelItem).lastMessageId, seq: (item as ChannelItem).readStateLatestActivitySeq },
          },
        })),
        ...(ids ? {} : {
          totalCount: items.length,
          totalUnreadCount: items.reduce((sum, item) => sum + item.unreadCount, 0),
          activeUnreadCount: items.reduce((sum, item) => sum + item.unreadCount, 0),
          hasMore: false,
          ...servedList,
        }),
      },
    };
  }) as typeof api.get;
}

function reset(opts: { followed?: FollowedThread[]; inbox?: Record<string, unknown>; channels?: unknown[] } = {}) {
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetInboxLocalReadSuppressionsForTests();
  resetInPlaceDriftForTests();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never, serverEpoch: 1 } as never);
  // Another channel is open, so a live reply counts unread.
  useMessageStore.setState({ currentUserId: ME, currentChannelId: "channel-open", unreadCounts: {} });
  useChannelStore.setState({ channels: (opts.channels ?? [{ id: "channel-244", name: "general", type: "channel", description: null, createdAt: "2026-01-01T00:00:00.000Z" }]) as never, dmChannels: [] });
  useThreadStore.setState({ followedThreads: opts.followed ?? [followedEntry()], followOverrides: {}, summaries: {} } as never);
  useInboxStore.setState({
    items: [otherRow()], groups: GROUPS, filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: 1, allCount: 1,
    totalUnreadCount: 0, activeUnreadCount: 0, hasAcceptedWindow: true, savedWindow: false,
    ...opts.inbox,
  });
  served = [];
  servedList = {};
  reads = [];
  listReadDetails = [];
  traces = [];
  __setStateTransitionEmitterForTest((name, attrs) => {
    if (name !== "slock.state.transition") return;
    const a = attrs as { key: { event: string; outcome: string }; meta: { outcomeDetail: string } } & Record<string, unknown>;
    traces.push({ event: a.key.event, outcome: a.key.outcome, detail: a.meta.outcomeDetail, attrs: a });
  });
  api.post = (async () => ({ data: {}, headers: {} })) as typeof api.post;
  serve();
  vi.useFakeTimers();
}

function restore() {
  api.get = originalGet;
  api.post = originalPost;
  vi.useRealTimers();
  __setStateTransitionEmitterForTest(null);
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

function threadUpdated(latestReply: Message, overrides: Record<string, unknown> = {}) {
  socketHandler("thread:updated")({
    parentMessageId: "parent-1", threadChannelId: "thread-244", replyCount: 2, lastReplyAt: latestReply.createdAt,
    participantIds: ["user-2", "user-3"], latestReply, ...overrides,
  });
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(Math.max(INBOX_BACKGROUND_REFRESH_INTERVAL_MS, ROW_REREAD_DELAY_MS) * 2);
}

const threadRows = () => useInboxStore.getState().items.filter((item): item is ThreadItem => item.kind === "thread");
const listReads = () => reads.filter((read) => read.ids === null);
const checks = () => traces.filter((trace) => trace.event === "activity:inplace_check");
const notListed = [{ ids: null, reason: "realtime_fallback", trigger: "thread_reply", refused: "not_listed" }];

test("flag on: a followed thread's reply inserts its row at the top, with no inbox read, noted for the check", async () => {
  reset();
  try {
    threadUpdated(reply());
    await settle();
    assert.deepEqual(reads, [], "no list read, no row read");
    const state = useInboxStore.getState();
    assert.equal(state.items.length, 2);
    const row = state.items[0] as ThreadItem;
    assert.equal(row.kind, "thread", "placed above the older row");
    assert.equal(row.threadChannelId, "thread-244");
    assert.equal(row.parentChannelName, "general");
    assert.equal(row.parentMessagePreview, "parent");
    assert.equal(row.latestActivityPreview, "another reply");
    assert.equal(row.latestActivitySenderName, "bob");
    assert.equal(row.latestActivitySeq, "51");
    assert.equal(row.replyCount, 2);
    assert.equal(row.unreadCount, 2, "the entry's unread and this reply");
    assert.equal(row.firstUnreadMessageId, "reply-1");
    assert.equal(row.hasMention, false);
    assert.equal(state.totalCount, 2, "new to the whole list");
    assert.equal(state.allCount, 2);
    assert.equal(state.totalUnreadCount, 2);
    assert.deepEqual(state.groups.map((group) => [group.channelId, group.count]), [["channel-244", 1], ["channel-older", 1]]);
    const inserted = traces.filter((trace) => trace.event === "activity:live_row_inserted");
    assert.equal(inserted.length, 1, "counted once");
    assert.equal(inserted[0]!.attrs["inbox.inplace.reread"], "inserted");
    // The later list answer judges it, as a patched row.
    served = [servedThread(), otherRow()];
    requestInboxBackgroundRefresh("resume_gap");
    await settle();
    const check = checks().find((trace) => trace.attrs["inbox.inplace.reread"] === "inserted");
    assert.ok(check, "an in-place check of the inserted row");
    assert.equal(check.attrs["inbox.inplace.result"], "match");
    assert.equal(check.attrs["inbox.inplace.row_existed"], "false");
    assert.equal(check.attrs["inbox.inplace.trigger"], "thread_reply");
  } finally { restore(); }
});

test("a later list answer reconciles the inserted row: one row, as served", async () => {
  reset();
  try {
    threadUpdated(reply());
    await settle();
    served = [servedThread({ unreadCount: 3, latestActivitySenderName: "Bob B." }), otherRow()];
    requestInboxBackgroundRefresh("resume_gap");
    await settle();
    const rows = threadRows();
    assert.equal(rows.length, 1, "no duplicate");
    assert.equal(rows[0]!.unreadCount, 3, "the answer at the row's position wins");
    assert.equal(rows[0]!.latestActivitySenderName, "Bob B.");
    const check = checks().find((trace) => trace.attrs["inbox.inplace.reread"] === "inserted");
    assert.equal(check?.attrs["inbox.inplace.result"], "unread", "the drift is reported");
  } finally { restore(); }
});

test("a lagging answer (the thread at its earlier reply) keeps the inserted reply, counted once", async () => {
  reset();
  try {
    threadUpdated(reply());
    await settle();
    served = [servedThread({ latestActivityMessageId: "reply-1", latestActivitySeq: "50", doneFrontierSeq: "50", readStateLatestActivitySeq: "50", unreadCount: 1, replyCount: 1, latestActivityPreview: "first", lastActivityAt: "2026-11-11T08:00:00.000Z", lastReplyAt: "2026-11-11T08:00:00.000Z" }), otherRow()];
    requestInboxBackgroundRefresh("resume_gap");
    await settle();
    const rows = threadRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.latestActivitySeq, "51");
    assert.equal(rows[0]!.unreadCount, 2);
    assert.equal(useInboxStore.getState().items[0]!.kind, "thread", "still at its place by time");
  } finally { restore(); }
});

test("the same reply on message:new after the insert is a repeat: no read", async () => {
  reset();
  try {
    threadUpdated(reply());
    socketHandler("message:new")(reply());
    await settle();
    assert.deepEqual(reads, []);
    assert.equal(threadRows().length, 1);
    assert.equal(threadRows()[0]!.unreadCount, 2, "counted once");
  } finally { restore(); }
});

test("my own reply inserts a read row (the send reads the thread)", async () => {
  reset();
  try {
    threadUpdated(reply({ senderId: ME, senderName: "me" }));
    await settle();
    assert.deepEqual(reads, []);
    assert.equal(threadRows()[0]!.unreadCount, 0);
    assert.equal(threadRows()[0]!.firstUnreadMessageId, null);
    assert.equal(useInboxStore.getState().totalUnreadCount, 0);
  } finally { restore(); }
});

test("a reply that mentions me in a read thread inserts it with its @", async () => {
  reset({ followed: [followedEntry({ unreadCount: 0, firstUnreadMessageId: null })] });
  try {
    threadUpdated(reply({ mentions: [{ type: "user", id: ME }] as Message["mentions"] }));
    await settle();
    assert.deepEqual(reads, []);
    const row = threadRows()[0]!;
    assert.equal(row.unreadCount, 1);
    assert.equal(row.hasMention, true);
    assert.equal(row.firstUnreadMessageId, "reply-2");
    assert.equal(row.firstMentionMessageId, "reply-2");
  } finally { restore(); }
});

test("more rows follow and its group is listed: the totals already count the thread past the window", async () => {
  reset({ inbox: { hasMore: true, totalCount: 40, allCount: 40, totalUnreadCount: 5, activeUnreadCount: 5, groups: [...GROUPS, { channelId: "channel-244", channelName: "general", channelType: "channel", count: 3, lastActivityAt: "2026-11-11T08:00:00.000Z" }] } });
  try {
    threadUpdated(reply());
    await settle();
    assert.deepEqual(reads, []);
    const state = useInboxStore.getState();
    assert.equal(state.totalCount, 40);
    assert.equal(state.totalUnreadCount, 6, "one more: this reply");
    assert.equal(state.groups.find((group) => group.channelId === "channel-244")?.count, 3);
  } finally { restore(); }
});

/** #244: the X-Raft-Fetch-Refused-Detail each fallback's list read carries (the guard that refused). */
const EXPECTED_DETAIL: Record<string, string> = {
  // Not followed: the reason the unfollowed-thread skip kept the read. Follow unknown (no entry, no summary) asks for the
  // thread's row instead of the list: inboxUnfollowedThreadReread.test.ts.
  "unfollowed in this session": "not_followed_parent_unknown",
  "the parent channel not known locally": "row_parent_unknown",
  "the parent channel archived": "row_parent_unknown",
  "the parent behind the history window": "row_parent_history",
  "no position on the entry": "row_no_position",
  "an earlier unread mention (its message unknown)": "row_mention_unknown",
  "the Unread filter": "not_settled",
  "a channel facet": "not_settled",
  "oldest first": "not_settled",
  "the saved page": "not_settled",
  "a row past the loaded window": "below_window",
  "a joint parent": "row_joint",
  "no parent channel in the reply": "row_not_thread",
  "a task conversation": "row_not_thread",
  "a system line": "row_system",
  "my own reply with mentions": "row_own_mentions",
  "a reply not newer than the entry": "row_not_newer",
};

const fallbacks: Array<[string, () => void, (() => void)?]> = [
  ["unfollowed in this session", () => reset(), () => useThreadStore.setState({ followOverrides: { "parent-1": false } })],
  ["the parent channel not known locally", () => reset({ channels: [] })],
  ["the parent channel archived", () => reset({ channels: [{ id: "channel-244", name: "general", type: "channel", archivedAt: "2026-11-01T00:00:00.000Z" }] })],
  ["the parent behind the history window", () => reset({ followed: [followedEntry({ parentInHistory: false })] })],
  ["no position on the entry", () => reset({ followed: [followedEntry({ latestActivitySeq: null })] })],
  ["an earlier unread mention (its message unknown)", () => reset({ followed: [followedEntry({ hasMention: true })] })],
  ["the Unread filter", () => reset({ inbox: { filter: "unread" } })],
  ["a channel facet", () => reset({ inbox: { channelFilterId: "channel-older" } })],
  ["oldest first", () => reset({ inbox: { sortDirection: "asc" } })],
  ["a read in flight", () => reset({ inbox: { loading: true } })],
  ["the saved page", () => reset({ inbox: { savedWindow: true } })],
  ["a row past the loaded window", () => reset({ inbox: { hasMore: true, items: [otherRow({ lastMessageAt: "2026-11-11T11:00:00.000Z" })] } })],
  ["a list read already asked for", () => reset(), () => { requestInboxBackgroundRefresh("resume_gap"); reads = []; }],
];

/**
 * #triage:#618: a row the frame cannot build, where a row read can (the list
 * settled, no hold): the thread's row is asked for alone (`?ids=`), never the
 * list (inboxUnlistedRow.ts; its answer is tests/inboxUnlistedRow.test.ts).
 */
const ROW_ASKED = new Set([
  "unfollowed in this session", "the parent channel not known locally", "the parent channel archived", "the parent behind the history window",
  "no position on the entry", "an earlier unread mention (its message unknown)", "no parent channel in the reply", "a task conversation",
  "a system line", "my own reply with mentions", "a reply not newer than the entry",
]);

function assertRowAsked() {
  assert.equal(threadRows().length, 0, "no row inserted from the frame");
  assert.deepEqual(listReads(), [], "no list re-read");
  assert.deepEqual(inboxRowRereadsForTests().pending, ["thread-244"], "the thread's row is asked for alone");
}

for (const [name, setUp, before] of fallbacks) {
  test(`${ROW_ASKED.has(name) ? "asks for the row alone" : "falls back to the list re-read"} (not_listed): ${name}`, async () => {
    setUp();
    try {
      before?.();
      threadUpdated(reply());
      await vi.advanceTimersByTimeAsync(0);
      if (ROW_ASKED.has(name)) return assertRowAsked();
      assert.equal(threadRows().length, 0, "no row inserted");
      if (EXPECTED_DETAIL[name]) assert.equal(listReadDetails.at(-1), EXPECTED_DETAIL[name], "why the row was not inserted (X-Raft-Fetch-Refused-Detail)");
      assert.equal(traces.filter((trace) => trace.event === "activity:live_row_inserted").length, 0);
      if (name !== "a list read already asked for" && name !== "a read in flight") assert.deepEqual(listReads().slice(0, 1), notListed);
    } finally { restore(); }
  });
}

const replyFallbacks: Array<[string, Partial<Message>]> = [
  ["a joint parent", { conversationContext: { channelType: "thread", parentMessageId: "parent-1", parentChannelId: "channel-244", parentChannelType: "joint" } }],
  ["no parent channel in the reply", { conversationContext: { channelType: "thread" } }],
  ["a task conversation", { conversationContext: { channelType: "task", parentChannelId: "channel-244", parentChannelType: "channel" } }],
  ["a system line", { messageType: "system", senderId: "system" }],
  ["my own reply with mentions", { senderId: ME, mentions: [{ type: "user", id: "user-2" }] as Message["mentions"] }],
  ["a reply not newer than the entry", { seq: 50 }],
];

for (const [name, overrides] of replyFallbacks) {
  test(`${ROW_ASKED.has(name) ? "asks for the row alone" : "falls back to the list re-read"} (not_listed): ${name}`, async () => {
    reset();
    try {
      threadUpdated(reply(overrides));
      await vi.advanceTimersByTimeAsync(0);
      if (ROW_ASKED.has(name)) return assertRowAsked();
      assert.equal(threadRows().length, 0, "no row inserted");
      assert.deepEqual(listReadDetails, [EXPECTED_DETAIL[name]], "why the row was not inserted (X-Raft-Fetch-Refused-Detail)");
      assert.deepEqual(listReads(), notListed);
    } finally { restore(); }
  });
}

test("a reply gap (the frame's count past the entry's plus one) re-reads the row alone, inserting nothing from the frame", async () => {
  reset();
  try {
    threadUpdated(reply(), { replyCount: 5 });
    await vi.advanceTimersByTimeAsync(0);
    assertRowAsked();
  } finally { restore(); }
});

test("buildInsertedThreadRow / insertedRowIndex (pure)", () => {
  const live = { trigger: "thread_reply" as const, counts: true, mention: false, loaded: false, event: "thread:updated" as const, open: false };
  const parent = { id: "channel-244", name: "general", type: "channel" };
  const frame = { parentMessageId: "parent-1", threadChannelId: "thread-244", replyCount: 2, latestReply: reply() };
  const built = buildInsertedThreadRow({ frame, live, followed: followedEntry(), parent, viewerId: ME });
  assert.ok(!("refused" in built));
  assert.deepEqual(built.state, { unreadCount: 2, hasMention: false, mentionOnly: false, position: "50", applied: [{ seq: "51", counts: true, mention: false }], inversionObserved: false });
  assert.deepEqual(buildInsertedThreadRow({ frame: { ...frame, latestReply: reply({ seq: undefined }) }, live, followed: followedEntry(), parent, viewerId: ME }), { refused: "no_seq" });
  assert.deepEqual(buildInsertedThreadRow({ frame, live: { ...live, loaded: true }, followed: followedEntry(), parent, viewerId: ME }), { refused: "loaded" });
  assert.deepEqual(buildInsertedThreadRow({ frame, live: { ...live, counts: false }, followed: followedEntry(), parent, viewerId: ME }), { refused: "unread_unknown" }, "read on arrival over unread replies");
  assert.deepEqual(buildInsertedThreadRow({ frame, live, followed: followedEntry({ unreadCount: 2, firstUnreadMessageId: null }), parent, viewerId: ME }), { refused: "unread_unknown" });
  // Delete for me (#proj-chat:#65): a root this person hid stays the muted line on the inserted row, not a thread without words.
  const hiddenRoot = buildInsertedThreadRow({ frame, live, followed: followedEntry({ hiddenForMe: true, parentMessagePreview: "" }), parent, viewerId: ME });
  assert.ok(!("refused" in hiddenRoot));
  assert.equal(hiddenRoot.row.hiddenForMe, true);
  assert.equal("hiddenForMe" in built.row, false);
  const older = otherRow();
  assert.equal(insertedRowIndex([older], built.row, true), 0);
  assert.equal(insertedRowIndex([otherRow({ lastMessageAt: "2026-11-12T00:00:00.000Z" })], built.row, false), 1);
  assert.equal(insertedRowIndex([otherRow({ lastMessageAt: "2026-11-12T00:00:00.000Z" })], built.row, true), null);
});

test("a row re-read of the inserted row judges it as inserted (scope=row)", async () => {
  reset();
  try {
    threadUpdated(reply());
    await settle();
    // An older reply this client never applied: the rule re-reads that one row.
    served = [servedThread(), otherRow()];
    socketHandler("message:new")(reply({ id: "reply-x", seq: 50 }));
    await settle();
    assert.deepEqual(reads.map((read) => [read.ids, read.reason]), [["thread-244", "position_reread"]], "the row, never the list");
    const check = checks().find((trace) => trace.attrs["inbox.inplace.scope"] === "row");
    assert.equal(check?.attrs["inbox.inplace.reread"], "inserted");
    assert.equal(check?.attrs["inbox.inplace.result"], "match");
  } finally { restore(); }
});

// Review of #15286 (1): a first-window answer that does not have the inserted row yet (the read model lags).
test("a first-window answer without the inserted row keeps it once, with its unread, and re-reads the row", async () => {
  reset();
  try {
    threadUpdated(reply());
    await settle();
    served = [otherRow()];
    requestInboxBackgroundRefresh("resume_gap");
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(threadRows().length, 1, "kept");
    assert.equal(useInboxStore.getState().items[0]!.kind, "thread", "at its place by time");
    assert.equal(useInboxStore.getState().totalUnreadCount, 2, "the answer's 0 plus the kept row's 2");
    // The view has caught up by the row read.
    served = [servedThread(), otherRow()];
    await settle();
    assert.deepEqual(reads.map((read) => [read.ids, read.reason, read.trigger]), [
      [null, "realtime_fallback", "resume_gap"],
      ["thread-244", "position_reread", "catch_up_retry"],
    ]);
    assert.equal(threadRows().length, 1, "no duplicate");
    assert.equal(threadRows()[0]!.unreadCount, 2);
    assert.equal(useInboxStore.getState().totalUnreadCount, 2);
  } finally { restore(); }
});

const rowReads = () => reads.filter((read) => read.ids === "thread-244" && read.trigger === "catch_up_retry");

// #raft-architecture:#66 (contract case left_out_row_read_omits_it_removed): the decisive row read decides, "not
// listed" included. A row read cannot tell "not listed" from "the view is behind": it is asked again
// ROW_INSERT_RETRIES times first, as an insert ask is.
test("an inserted row the server never lists: removed once its row read and the retries all leave it out, no list re-read", async () => {
  reset();
  try {
    threadUpdated(reply());
    await settle();
    served = [otherRow()];
    requestInboxBackgroundRefresh("resume_gap");
    for (let i = 0; i < ROW_INSERT_RETRIES + 2; i += 1) await settle();
    assert.deepEqual(reads.map((read) => [read.ids, read.trigger]), [
      [null, "resume_gap"],
      ...Array.from({ length: ROW_INSERT_RETRIES + 1 }, () => ["thread-244", "catch_up_retry"]),
    ], "bounded: the row read and its retries, no list read");
    assert.equal(threadRows().length, 0, "removed by the last row read that leaves it out");
    assert.equal(useInboxStore.getState().totalUnreadCount, 0);
  } finally { restore(); }
});

// Tenny's review of #18678: a view more than one re-read delay behind leaves the inserted row out of its first row
// read; it lists it on the next. The row never leaves the list (no "appeared, then flashed away").
test("an inserted row a lagging row read leaves out once and the next lists: it never leaves the list", async () => {
  reset();
  try {
    threadUpdated(reply());
    await settle();
    served = [otherRow()];
    requestInboxBackgroundRefresh("resume_gap");
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(threadRows().length, 1, "kept by the first window");
    for (let step = 0; rowReads().length < 1 && step < 20; step += 1) {
      await vi.advanceTimersByTimeAsync(100);
      assert.equal(threadRows().length, 1, "still listed while the first row read is out");
    }
    assert.equal(rowReads().length, 1, "the first row read went (and left the row out)");
    served = [servedThread(), otherRow()];
    for (let step = 0; rowReads().length < 2 && step < 40; step += 1) {
      await vi.advanceTimersByTimeAsync(100);
      assert.equal(threadRows().length, 1, "not removed by the row read that left it out");
    }
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(rowReads().length, 2, "asked again");
    assert.equal(threadRows().length, 1, "the second row read lists it");
    assert.equal(threadRows()[0]!.latestActivitySeq, "51");
    assert.equal(useInboxStore.getState().totalUnreadCount, 2);
    await settle();
    assert.equal(rowReads().length, 2, "no more row reads");
    assert.ok(!listReads().some((read) => read.trigger === "row_missing"), "no list re-read");
  } finally { restore(); }
});

test("more rows follow and its group is not listed: new to the list, the full +1", async () => {
  reset({ inbox: { hasMore: true, totalCount: 40, allCount: 40, totalUnreadCount: 5, activeUnreadCount: 5 } });
  try {
    threadUpdated(reply());
    await settle();
    assert.deepEqual(reads, []);
    const state = useInboxStore.getState();
    assert.equal(state.totalCount, 41);
    assert.equal(state.allCount, 41);
    assert.equal(state.totalUnreadCount, 7, "its whole unread");
    assert.equal(state.groups.find((group) => group.channelId === "channel-244")?.count, 1);
  } finally { restore(); }
});

// Review of #15286 (3): the local holds.
const holds: Array<[string, () => Promise<void> | void]> = [
  ["a local Done hold", async () => {
    useInboxStore.setState({ items: [servedThread({ latestActivityMessageId: "reply-1", latestActivitySeq: "50", doneFrontierSeq: "50", readStateLatestActivitySeq: "50", unreadCount: 1, replyCount: 1, lastActivityAt: "2026-11-11T08:00:00.000Z" }), otherRow()] });
    await useInboxStore.getState().markDone(useInboxStore.getState().items[0]!);
  }],
  ["a local read hold", async () => {
    const row = servedThread({ latestActivityMessageId: "reply-1", latestActivitySeq: "50", doneFrontierSeq: "50", readStateLatestActivitySeq: "50", unreadCount: 1, replyCount: 1, lastActivityAt: "2026-11-11T08:00:00.000Z" });
    useInboxStore.setState({ items: [row, otherRow()] });
    await useInboxStore.getState().markRead(row);
    // The row leaves the loaded list (another answer), the read hold stays.
    useInboxStore.setState({ items: [otherRow()] });
  }],
  ["a Mark as Unread", () => setScopeMarkedUnread("thread-244", true)],
];

for (const [name, hold] of holds) {
  test(`falls back to the list re-read (not_listed): ${name}`, async () => {
    reset();
    try {
      await hold();
      served = [otherRow()];
      await settle();
      useThreadStore.setState({ followedThreads: [followedEntry()], followOverrides: {} } as never);
      reads = [];
      listReadDetails = [];
      threadUpdated(reply());
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(threadRows().length, 0, "no row inserted");
      assert.deepEqual(listReadDetails, ["row_held"]);
      assert.deepEqual(listReads(), notListed);
    } finally { setScopeMarkedUnread("thread-244", false); restore(); }
  });
}

test("asks for the row alone (not_listed): the thread's loaded messages already set its unread (live.loaded)", async () => {
  reset();
  try {
    setCurrentPrincipalId(ME);
    consumeReadStateUpdate({ serverId: SERVER, scopeId: "thread-244", maxReadSeq: 50, readStateVersion: 9 });
    useMessageStore.setState((state) => ({
      channelMessages: { ...state.channelMessages, "thread-244": [reply({ id: "reply-1", seq: 50 }), reply()] },
      channelWindowMeta: { ...state.channelWindowMeta, "thread-244": { hasNewer: false, hasOlder: true, loading: false } as never },
    }));
    assert.equal(liveActivityUnread(reply(), "thread_reply").loaded, true, "the case under test");
    threadUpdated(reply());
    await vi.advanceTimersByTimeAsync(0);
    assertRowAsked();
  } finally { setCurrentPrincipalId(null); restore(); }
});

// Re-review of #15286 (1): with more rows to follow, the loaded tail carries the row the answer left out.
for (const groupListed of [true, false]) {
  test(`more rows, tail preserved (group ${groupListed ? "listed" : "not listed"}): the lagging answer keeps the inserted row at the top, its unread in the badge, and re-reads it`, async () => {
    const group = { channelId: "channel-244", channelName: "general", channelType: "channel" as const, count: 3, lastActivityAt: "2026-11-11T08:00:00.000Z" };
    reset({ inbox: { hasMore: true, totalCount: 40, allCount: 40, totalUnreadCount: 5, activeUnreadCount: 5, groups: groupListed ? [...GROUPS, group] : GROUPS } });
    try {
      threadUpdated(reply());
      await settle();
      const badge = useInboxStore.getState().totalUnreadCount;
      assert.equal(badge, groupListed ? 6 : 7);
      // The view does not have the reply yet: the server's totals are as before the insert.
      served = [otherRow()];
      servedList = { hasMore: true, totalCount: 40, totalUnreadCount: 5, activeUnreadCount: 5 };
      requestInboxBackgroundRefresh("resume_gap");
      await vi.advanceTimersByTimeAsync(0);
      const state = useInboxStore.getState();
      assert.equal(state.items[0]!.kind, "thread", "at its place by time, not at the tail");
      assert.equal(threadRows().length, 1);
      assert.equal(state.totalUnreadCount, badge, "its unread stays in the badge");
      served = [servedThread(), otherRow()];
      await settle();
      assert.ok(reads.some((read) => read.ids === "thread-244" && read.trigger === "catch_up_retry"), "the row is re-read");
    } finally { restore(); }
  });
}

// Re-review of #15286 (4): a load-more page never has the inserted row; it keeps nothing and spends no keep.
test("a load-more page without the inserted row leaves the badge at the server's total, re-reads nothing, and a later lagging first window still keeps the row", async () => {
  reset({ inbox: { hasMore: true, totalCount: 40, allCount: 40, totalUnreadCount: 5, activeUnreadCount: 5 } });
  try {
    threadUpdated(reply());
    await settle();
    assert.equal(threadRows().length, 1);
    // Page 2: the read model has caught up, its totals count the reply.
    served = [otherRow({ channelId: "channel-page-2", lastMessageAt: "2026-11-11T07:00:00.000Z" })];
    servedList = { hasMore: false, totalCount: 41, totalUnreadCount: 7, activeUnreadCount: 7 };
    await useInboxStore.getState().loadInbox();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(useInboxStore.getState().totalUnreadCount, 7, "the server's total, no keep delta on top");
    assert.equal(threadRows().length, 1);
    await vi.advanceTimersByTimeAsync(5_000);
    assert.ok(!reads.some((read) => read.trigger === "catch_up_retry"), "no row re-read");
    // A lagging first window afterwards still keeps the row once.
    served = [otherRow()];
    servedList = { hasMore: true, totalCount: 40, totalUnreadCount: 5, activeUnreadCount: 5 };
    requestInboxBackgroundRefresh("resume_gap");
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(threadRows().length, 1, "kept by the first window");
    assert.equal(useInboxStore.getState().items[0]!.kind, "thread");
  } finally { restore(); }
});

// Re-review of #15286 (2): a later reply moved the inserted row on before the lagging answer.
test("a row a second reply moved on is still kept through a lagging answer", async () => {
  reset();
  try {
    threadUpdated(reply());
    await settle();
    threadUpdated(reply({ id: "reply-3", seq: 52, content: "third", createdAt: "2026-11-11T10:00:09.000Z" }), { replyCount: 3 });
    await settle();
    assert.deepEqual(reads, []);
    assert.equal(threadRows()[0]!.latestActivitySeq, "52");
    assert.equal(threadRows()[0]!.unreadCount, 3);
    served = [otherRow()];
    requestInboxBackgroundRefresh("resume_gap");
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(threadRows().length, 1, "kept");
    assert.equal(threadRows()[0]!.latestActivitySeq, "52");
    assert.equal(useInboxStore.getState().totalUnreadCount, 3);
  } finally { restore(); }
});

// Re-review of #15286 (3): past the 90 s stale-list bound, an answer without the row wins.
test("past 90 s, an answer without the inserted row drops it and re-reads nothing", async () => {
  reset();
  try {
    threadUpdated(reply());
    await settle();
    vi.setSystemTime(Date.now() + 91_000);
    served = [otherRow()];
    requestInboxBackgroundRefresh("resume_gap");
    await settle();
    assert.equal(threadRows().length, 0);
    assert.equal(useInboxStore.getState().totalUnreadCount, 0);
    assert.ok(!reads.some((read) => read.trigger === "catch_up_retry"), "no row read");
  } finally { restore(); }
});

// #raft-architecture:#66: a listed row a live message lifted is a live move as an inserted one is (one rule, shared
// activityRowLeftOut; contract cases left_out_lifted_row_kept_and_reread, left_out_row_read_lists_it_stays,
// left_out_row_read_omits_it_removed). Before, only inserted rows were kept: a lagging first window put a lifted
// row back in the loaded tail (or dropped it), Lagoon's root report in #raft-architecture:01d79dc0.
describe("a listed row a live message lifted, then left out by a lagging first window", () => {
  /** The thread listed below the other row, at reply-1 (seq 50). */
  const listedThread = () => servedThread({
    latestActivityMessageId: "reply-1", latestActivitySeq: "50", doneFrontierSeq: "50", readStateLatestActivitySeq: "50",
    latestActivityPreview: "first reply", unreadCount: 1, replyCount: 1, lastActivityAt: "2026-11-11T08:00:00.000Z", lastReplyAt: "2026-11-11T08:00:00.000Z",
  });
  const inbox = { items: [otherRow(), listedThread()], hasMore: true, totalCount: 40, allCount: 40, totalUnreadCount: 1, activeUnreadCount: 1 };
  const lagging = { hasMore: true, totalCount: 40, totalUnreadCount: 1, activeUnreadCount: 1 };

  async function liftThenLaggingWindow() {
    socketHandler("message:new")(reply());
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(useInboxStore.getState().items[0]!.kind, "thread", "lifted to the top");
    assert.equal(threadRows()[0]!.latestActivitySeq, "51");
    // The view does not have reply-2 yet, and its first window leaves the thread out (it sits past the window).
    served = [otherRow()];
    servedList = lagging;
    reads = [];
    requestInboxBackgroundRefresh("resume_gap");
    await vi.advanceTimersByTimeAsync(0);
  }

  test("kept as shown at its place by time, its unread in the badge, and only that row re-read", async () => {
    reset({ inbox });
    try {
      await liftThenLaggingWindow();
      const state = useInboxStore.getState();
      assert.equal(state.items[0]!.kind, "thread", "not demoted to the loaded tail");
      assert.equal(threadRows().length, 1, "once");
      assert.equal(threadRows()[0]!.latestActivitySeq, "51");
      assert.equal(threadRows()[0]!.unreadCount, 2);
      assert.equal(state.totalUnreadCount, 2, "the answer's 1 counted the thread at 1; the kept row shows 2");
      const check = traces.find((trace) => trace.event === "activity:inplace_check" && trace.attrs["inbox.inplace.result"] === "absent");
      assert.match(check?.detail ?? "", /;keep=live_moved/, "the list check says the row is kept as a live move");
      await vi.advanceTimersByTimeAsync(ROW_REREAD_DELAY_MS + 100);
      assert.deepEqual(reads.map((read) => [read.ids, read.trigger]), [[null, "resume_gap"], ["thread-244", "catch_up_retry"]], "one row read, no list read");
    } finally { restore(); }
  });

  test("the row read lists it: it stays", async () => {
    reset({ inbox });
    try {
      await liftThenLaggingWindow();
      served = [servedThread(), otherRow()];
      await settle();
      assert.equal(threadRows().length, 1);
      assert.equal(threadRows()[0]!.latestActivitySeq, "51");
      assert.equal(threadRows()[0]!.unreadCount, 2);
      assert.equal(useInboxStore.getState().items[0]!.kind, "thread");
      assert.ok(!reads.some((read) => read.ids === null && read.trigger === "row_missing"), "no list re-read");
    } finally { restore(); }
  });

  test("the row read and its retries leave it out: removed, the totals lose what keeping it added, no list re-read", async () => {
    reset({ inbox });
    try {
      await liftThenLaggingWindow();
      served = [otherRow()];
      for (let i = 0; i < ROW_INSERT_RETRIES + 2; i += 1) await settle();
      assert.equal(threadRows().length, 0, "the decisive row read decides: not listed");
      const state = useInboxStore.getState();
      // The lagging answer's 1 counted the thread at its baseline (1); keeping it added 2 - 1, and removing it
      // takes that 1 back, not its full 2 (the server's next answer settles the baseline).
      assert.equal(state.totalUnreadCount, 1);
      assert.equal(state.activeUnreadCount, 1);
      assert.equal(state.totalCount, 39);
      assert.deepEqual(reads.map((read) => [read.ids, read.trigger]), [
        [null, "resume_gap"],
        ...Array.from({ length: ROW_INSERT_RETRIES + 1 }, () => ["thread-244", "catch_up_retry"]),
      ]);
    } finally { restore(); }
  });

  test("a lagging row read leaves it out once, the next lists it: it never leaves the list", async () => {
    reset({ inbox });
    try {
      await liftThenLaggingWindow();
      for (let step = 0; rowReads().length < 1 && step < 20; step += 1) await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(rowReads().length, 1);
      assert.equal(threadRows().length, 1, "the first row read left it out: still listed");
      served = [servedThread(), otherRow()];
      await settle();
      assert.equal(rowReads().length, 2);
      assert.equal(threadRows().length, 1);
      assert.equal(threadRows()[0]!.latestActivitySeq, "51");
      assert.equal(useInboxStore.getState().items[0]!.kind, "thread");
    } finally { restore(); }
  });

  test("an answer that delivers the live position ends the keep: a later first window without the row is not kept", async () => {
    reset({ inbox });
    try {
      socketHandler("message:new")(reply());
      await vi.advanceTimersByTimeAsync(0);
      served = [servedThread(), otherRow()];
      servedList = { hasMore: false };
      requestInboxBackgroundRefresh("resume_gap");
      await settle();
      assert.equal(threadRows()[0]!.latestActivitySeq, "51", "the answer has the live position");
      served = [otherRow()];
      reads = [];
      requestInboxBackgroundRefresh("resume_gap");
      await settle();
      assert.equal(threadRows().length, 0, "the answer covered the move: it speaks for the row now");
      assert.ok(!reads.some((read) => read.trigger === "catch_up_retry"), "no row read");
    } finally { restore(); }
  });
});
