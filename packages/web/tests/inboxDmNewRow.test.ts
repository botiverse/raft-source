/**
 * #triage:#618: a `dm:new` no longer re-reads the whole Activity list. A DM
 * already listed reads nothing (its `message:new` keeps the row); one not
 * listed is asked for alone (`?ids=`, trigger `dm_new`) and inserted from the
 * answer. Flag off, a list not settled, or a row that cannot be inserted
 * re-read the list as before.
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
const { default: api } = await import("../src/api/client");

const SERVER = "server-618";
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
    const items = served.filter((item) => !wanted || wanted.has((item as ChannelItem).channelId));
    return {
      headers: {},
      data: {
        items: items.map((item) => ({
          ...item,
          readState: { kind: "present", readStateVersion: 1, maxReadSeq: "0", latestActivity: { messageId: (item as ChannelItem).lastMessageId, seq: (item as ChannelItem).readStateLatestActivitySeq } },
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

function dmNew(channelId = "dm-618") {
  const bindings = buildMainLayoutSocketBindings(
    { connected: true, emit() {}, on() {}, off() {}, onAny() {}, offAny() {}, disconnect() {}, connect() {} } as never,
    requestInboxBackgroundRefresh, async () => {}, () => {}, () => {},
  );
  const binding = bindings.find((item) => item.event === "dm:new");
  assert.ok(binding);
  (binding.handler as (payload: unknown) => void)({ channelId });
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(Math.max(INBOX_BACKGROUND_REFRESH_INTERVAL_MS, ROW_REREAD_DELAY_MS) * 4);
}

const listReads = () => reads.filter((read) => read.ids === null);
const rowReads = () => reads.filter((read) => read.ids !== null);
const keys = () => useInboxStore.getState().items.map((item) => (item as ChannelItem).channelId);

test("a DM not listed: its row alone is read and inserted at the top, no list read", async () => {
  reset();
  try {
    served = [dmRow(), row()];
    dmNew();
    await settle();
    assert.deepEqual(listReads(), [], "no full Activity reload");
    assert.deepEqual(rowReads().map(({ ids, reason, trigger }) => ({ ids, reason, trigger })), [{ ids: "dm-618", reason: "position_reread", trigger: "dm_new" }]);
    assert.deepEqual(keys(), ["dm-618", "channel-older"], "the DM row goes in at its place by time");
    const state = useInboxStore.getState();
    assert.equal(state.items[0]!.unreadCount, 1);
    assert.equal(state.totalUnreadCount, 1, "its unread is counted");
    assert.equal(state.activeUnreadCount, 1);
    assert.equal(state.totalCount, 2);
    assert.equal(state.allCount, 2);
    assert.deepEqual(state.groups.map((group) => [group.channelId, group.count]), [["dm-618", 1], ["channel-older", 1]], "its facet is listed");
  } finally { restore(); }
});

test("a DM already listed: nothing is read (its message:new keeps the row)", async () => {
  reset({ inbox: { items: [dmRow({ unreadCount: 0 }), row()], totalCount: 2, allCount: 2 } });
  try {
    served = [dmRow(), row()];
    dmNew();
    await settle();
    assert.deepEqual(reads, []);
    assert.deepEqual(keys(), ["dm-618", "channel-older"]);
  } finally { restore(); }
});

test("an answer without the DM: asked again (ROW_INSERT_RETRIES), then nothing (not this person's row)", async () => {
  reset();
  try {
    served = [row()];
    dmNew();
    await settle();
    assert.equal(rowReads().length, 1 + ROW_INSERT_RETRIES, "retried for the view's lag");
    assert.deepEqual(listReads(), []);
    assert.deepEqual(keys(), ["channel-older"]);
  } finally { restore(); }
});

test("more rows follow and the DM's facet is listed: the list is re-read (not_listed, row_loaded)", async () => {
  reset({ inbox: { hasMore: true, groups: [...GROUPS, { channelId: "dm-618", channelName: "bob", channelType: "dm", count: 1, lastActivityAt: "2026-11-01T00:00:00.000Z" }] } });
  try {
    served = [dmRow(), row()];
    dmNew();
    await settle();
    assert.deepEqual(listReads().map(({ trigger, refused, detail }) => ({ trigger, refused, detail })), [{ trigger: "dm_new", refused: "not_listed", detail: "row_loaded" }]);
  } finally { restore(); }
});

for (const [name, opts] of [
  ["flag off", { flagOn: false }],
  ["a filter on (not the plain All list)", { inbox: { filter: "unread" } }],
  ["a list read in flight", { inbox: { loading: true } }],
] as const) {
  test(`keeps the list re-read (dm_new): ${name}`, async () => {
    reset(opts as never);
    try {
      served = [dmRow(), row()];
      dmNew();
      await settle();
      assert.deepEqual(rowReads(), []);
      assert.ok(listReads().length >= 1);
      assert.equal(listReads()[0]!.trigger, "dm_new");
    } finally { restore(); }
  });
}
