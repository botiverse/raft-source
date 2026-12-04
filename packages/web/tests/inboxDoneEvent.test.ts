/**
 * #triage:#632: `activity_done:updated` (this person's Done / undone of one
 * Activity row, on any of their devices) applied to that row alone: done drops
 * the row when the Done covers it (newer activity keeps it; a repeat, or the
 * device that did it, is a no-op), undone reads that row by id and inserts it.
 * Never a whole-list read.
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
const { ROW_REREAD_DELAY_MS, resetInboxRowPositionForTests } = await import("../src/store/inboxRowPosition");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { useChannelStore } = await import("../src/store/channelStore");
const { buildMainLayoutSocketBindings } = await import("../src/store/socketBridge");
const { INBOX_ROW_POSITION_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { default: api } = await import("../src/api/client");
const { ACTIVITY_DONE_UPDATED_EVENT } = await import("@botiverse/raft-shared");

const SERVER = "server-632";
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

const dmRow = (overrides: Partial<ChannelItem> = {}) => row({
  kind: "dm", channelId: "dm-618", channelName: "bob", channelType: "dm", lastMessageId: "dm-message-1",
  latestActivitySeq: "7", doneFrontierSeq: "7", readStateLatestActivitySeq: "7", lastMessageAt: "2026-11-11T10:00:00.000Z",
  lastMessagePreview: "hi", lastMessageSenderId: "user-3", lastMessageSenderName: "bob", unreadCount: 1, firstUnreadMessageId: "dm-message-1",
  ...overrides,
} as Partial<ChannelItem>);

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
    const idOf = (item: InboxItem) => (item.kind === "thread" ? item.threadChannelId : (item as ChannelItem).channelId);
    const items = served.filter((item) => !wanted || wanted.has(idOf(item)));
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

function emitDone(payload: Record<string, unknown>) {
  const bindings = buildMainLayoutSocketBindings(
    { connected: true, emit() {}, on() {}, off() {}, onAny() {}, offAny() {}, disconnect() {}, connect() {} } as never,
    requestInboxBackgroundRefresh, async () => {}, () => {}, () => {},
  );
  const binding = bindings.find((item) => item.event === ACTIVITY_DONE_UPDATED_EVENT);
  assert.ok(binding, "the bridge binds activity_done:updated");
  (binding.handler as (payload: unknown) => void)({ serverId: SERVER, ...payload });
}

type ThreadItem = Extract<InboxItem, { kind: "thread" }>;
function threadRow(overrides: Partial<ThreadItem> = {}): ThreadItem {
  return {
    kind: "thread", threadChannelId: "thread-632", parentMessageId: "parent-1", parentChannelId: "channel-older",
    parentChannelName: "random", parentChannelType: "channel", parentMessagePreview: "parent", parentMessageSenderType: "user",
    parentMessageSenderId: "user-2", latestActivityPreview: "a reply", latestActivitySenderType: "user",
    latestActivitySenderId: "user-3", latestActivitySenderName: "bob", latestActivityMessageId: "reply-1",
    latestActivitySeq: "51", doneFrontierSeq: "51", readStateLatestActivitySeq: "51", replyCount: 1,
    lastActivityAt: "2026-11-11T08:00:00.000Z", lastReplyAt: "2026-11-11T08:00:00.000Z", unreadCount: 1, hasMention: false,
    firstUnreadMessageId: "reply-1", firstMentionMessageId: null, taskNumber: null, taskStatus: null, taskClaimedByName: null,
    isFollowing: true, ...overrides,
  } as unknown as ThreadItem;
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(Math.max(INBOX_BACKGROUND_REFRESH_INTERVAL_MS, ROW_REREAD_DELAY_MS) * 4);
}

const listReads = () => reads.filter((read) => read.ids === null);
const rowReads = () => reads.filter((read) => read.ids !== null);
const keys = () => useInboxStore.getState().items.map((item) => (item.kind === "thread" ? item.threadChannelId : (item as ChannelItem).channelId));


test("done covering the row drops it, held against a stale list answer; a repeat (the device that did it) is a no-op", async () => {
  reset({ inbox: { items: [dmRow(), row()], totalCount: 2, allCount: 2, totalUnreadCount: 1, activeUnreadCount: 1 } });
  try {
    emitDone({ rowKind: "dm", rowId: "dm-618", done: true, position: "7" });
    assert.deepEqual(keys(), ["channel-older"]);
    const state = useInboxStore.getState();
    assert.equal(state.totalCount, 1);
    assert.equal(state.totalUnreadCount, 0);
    emitDone({ rowKind: "dm", rowId: "dm-618", done: true, position: "7" });
    assert.deepEqual(keys(), ["channel-older"], "idempotent");
    await settle();
    assert.deepEqual(reads, [], "nothing is read for a done");
    // A list answer still carrying the Done row (a lagging view) does not bring it back.
    served = [dmRow(), row()];
    requestInboxBackgroundRefresh("activity_changed");
    await settle();
    assert.equal(listReads().length, 1, "the stale list answer was read");
    assert.deepEqual(keys(), ["channel-older"], "the Done hold keeps it out");
  } finally { restore(); }
});

test("done below the row's newest activity keeps it (a message came after the Done)", async () => {
  reset({ inbox: { items: [dmRow({ latestActivitySeq: "9" }), row()], totalCount: 2, allCount: 2 } });
  try {
    emitDone({ rowKind: "dm", rowId: "dm-618", done: true, position: "7" });
    await settle();
    assert.deepEqual(keys(), ["dm-618", "channel-older"]);
    assert.deepEqual(reads, []);
  } finally { restore(); }
});

test("a thread / task row and a channel row: done drops it; another server's event and a malformed one do nothing", async () => {
  reset({ inbox: { items: [row(), threadRow()], totalCount: 2, allCount: 2, totalUnreadCount: 1, activeUnreadCount: 1 } });
  try {
    emitDone({ serverId: "another-server", rowKind: "thread", rowId: "thread-632", done: true, position: "51" });
    emitDone({ rowKind: "thread", rowId: "thread-632", done: true, position: "5x" });
    emitDone({ rowKind: "thread", rowId: "thread-632", done: false, position: "51" });
    assert.deepEqual(keys(), ["channel-older", "thread-632"]);
    emitDone({ rowKind: "task", rowId: "thread-632", done: true, position: "51" });
    assert.deepEqual(keys(), ["channel-older"]);
    emitDone({ rowKind: "channel", rowId: "channel-older", done: true, position: "40" });
    assert.deepEqual(keys(), []);
    await settle();
    assert.deepEqual(reads, []);
  } finally { restore(); }
});

test("a joint row is left to the sync pull (its seqs are another server's)", async () => {
  reset({ inbox: { items: [row({ channelType: "joint" })] } });
  try {
    emitDone({ rowKind: "channel", rowId: "channel-older", done: true, position: "99" });
    assert.deepEqual(keys(), ["channel-older"]);
  } finally { restore(); }
});

for (const [name, opts] of [["flag on", { flagOn: true }], ["flag off", { flagOn: false }]] as const) {
  test(`undone of a row done here: its Done hold is released, the row alone is read (row_undone) and inserted, no list read (${name})`, async () => {
    reset({ ...opts, inbox: { items: [dmRow(), row()], totalCount: 2, allCount: 2, totalUnreadCount: 1, activeUnreadCount: 1 } });
    try {
      emitDone({ rowKind: "dm", rowId: "dm-618", done: true, position: "7" });
      assert.deepEqual(keys(), ["channel-older"]);
      served = [dmRow(), row()];
      emitDone({ rowKind: "dm", rowId: "dm-618", done: false, position: null });
      await settle();
      assert.deepEqual(listReads(), [], "no full Activity reload");
      assert.deepEqual(rowReads().map(({ ids, reason, trigger }) => ({ ids, reason, trigger })), [{ ids: "dm-618", reason: "position_reread", trigger: "row_undone" }]);
      assert.deepEqual(keys(), ["dm-618", "channel-older"]);
      assert.equal(useInboxStore.getState().totalCount, 2);
    } finally { restore(); }
  });
}

test("undone of a row already listed (the device that did it put it back) reads nothing", async () => {
  reset({ inbox: { items: [dmRow(), row()], totalCount: 2, allCount: 2 } });
  try {
    emitDone({ rowKind: "dm", rowId: "dm-618", done: false, position: null });
    await settle();
    assert.deepEqual(reads, []);
  } finally { restore(); }
});

test("undone while the list is filtered reads nothing: the next list read shows it", async () => {
  reset({ inbox: { filter: "unread" } });
  try {
    emitDone({ rowKind: "dm", rowId: "dm-618", done: false, position: null });
    await settle();
    assert.deepEqual(reads, []);
  } finally { restore(); }
});

test("an object row: done through its newest event drops it; newer events keep it; undone releases the hold and reads nothing (its activity:changed reads the list)", async () => {
  const objectRow = (doneFrontierSeq: string) => ({
    kind: "object", objectKind: "artifact", objectId: "artifact-632", summary: null, home: { kind: "server" },
    latestEvent: { at: "2026-11-11T11:00:00.000Z" }, preview: null, target: null, unreadCount: 1, hasMention: false,
    isFollowing: true, lastActivityAt: "2026-11-11T11:00:00.000Z", doneFrontierSeq,
  }) as unknown as InboxItem;
  reset({ inbox: { items: [objectRow("12"), row()], objectCount: 1, objectUnreadCount: 1, objectMentionUnreadCount: 0 } });
  try {
    emitDone({ rowKind: "object", rowId: "artifact-632", objectKind: "artifact", done: true, position: "11" });
    assert.equal(useInboxStore.getState().items.length, 2, "an event after the Done keeps it");
    emitDone({ rowKind: "object", rowId: "artifact-632", done: true, position: "12" });
    assert.equal(useInboxStore.getState().items.length, 2, "no objectKind: not an event");
    emitDone({ rowKind: "object", rowId: "artifact-632", objectKind: "artifact", done: true, position: "12" });
    assert.deepEqual(keys(), ["channel-older"]);
    assert.equal(useInboxStore.getState().objectUnreadCount, 0);
    emitDone({ rowKind: "object", rowId: "artifact-632", objectKind: "artifact", done: false, position: null });
    await settle();
    assert.deepEqual(reads, []);
  } finally { restore(); }
});
