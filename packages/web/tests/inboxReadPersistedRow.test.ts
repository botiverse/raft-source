/**
 * #triage:#618: a read persisted here for a conversation the loaded Activity
 * list does not show re-read the whole list (`read_persisted`). With the
 * flag on and the settled plain All list it reads nothing unless the row may
 * be past the loaded window (its facet has rows not loaded); every list read
 * left says why (`X-Raft-Fetch-Refused`). #triage:#645: one persisted while
 * a list read is in flight waits for it and is decided on the settled list.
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

const { useInboxStore, cancelInboxBackgroundRefresh, INBOX_BACKGROUND_REFRESH_INTERVAL_MS } = await import("../src/store/inboxStore");
const { resetInPlaceDriftForTests } = await import("../src/store/inboxInPlaceUnread");
const { ROW_REREAD_DELAY_MS, resetInboxRowPositionForTests } = await import("../src/store/inboxRowPosition");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { useChannelStore } = await import("../src/store/channelStore");
const { INBOX_ROW_POSITION_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { notifyChannelReadPersistedLocally } = await import("../src/store/readStateSync");
const { setCurrentPrincipalId } = await import("../src/store/principalRuntime");
const { useThreadStore } = await import("../src/store/threadStore");
const { noteUncertainFacet } = await import("../src/store/inboxRowInsert");
const { READ_PERSISTED_WAIT_MS } = await import("../src/store/inboxReadPersistedRow");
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

const GROUPS = [{ channelId: "channel-older", channelName: "random", channelType: "channel" as const, count: 1, lastActivityAt: "2026-11-11T09:00:00.000Z" }];

let served: InboxItem[] = [];
/** While set, a list read waits for it before it answers (a read in flight). */
let hold: Promise<void> | null = null;
let servedHasMore = false;
let servedGroups: unknown[] | undefined;
let reads: Array<{ ids: string | null; reason: unknown; trigger: unknown; refused: unknown; detail: unknown }> = [];

function serve() {
  api.get = (async (url: string, config?: { params?: { ids?: string }; headers?: Record<string, string> }) => {
    if (url !== "/channels/inbox") return { data: {}, headers: {} };
    const ids = config?.params?.ids ?? null;
    const headers = config?.headers ?? {};
    reads.push({ ids, reason: headers["X-Raft-Fetch-Reason"], trigger: headers["X-Raft-Fetch-Trigger"], refused: headers["X-Raft-Fetch-Refused"], detail: headers["X-Raft-Fetch-Refused-Detail"] });
    const wanted = ids ? new Set(ids.split(",")) : null;
    const items = served.filter((item) => !wanted || wanted.has((item as ChannelItem).channelId));
    if (hold && !ids) await hold;
    return {
      headers: {},
      data: {
        items: items.map((item) => ({
          ...item,
          readState: { kind: "present", readStateVersion: 1, maxReadSeq: "0", latestActivity: { messageId: (item as ChannelItem).lastMessageId, seq: (item as ChannelItem).readStateLatestActivitySeq } },
        })),
        ...(ids ? {} : { totalCount: items.length, totalUnreadCount: items.reduce((sum, item) => sum + item.unreadCount, 0), activeUnreadCount: items.reduce((sum, item) => sum + item.unreadCount, 0), hasMore: servedHasMore, ...(servedGroups ? { groups: servedGroups } : {}) }),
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
  useChannelStore.setState({ channels: [{ id: "channel-general", name: "general", type: "channel" }, { id: "channel-older", name: "random", type: "channel" }] as never, dmChannels: [] });
  useThreadStore.setState({ followedThreads: [] } as never);
  setCurrentPrincipalId("user-me");
  useInboxStore.setState({
    items: [row()], groups: GROUPS, filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: 1, allCount: 1,
    totalUnreadCount: 0, activeUnreadCount: 0, hasAcceptedWindow: true, savedWindow: false,
    ...opts.inbox,
  });
  served = [];
  hold = null;
  servedHasMore = false;
  servedGroups = undefined;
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
  setCurrentPrincipalId(null);
}

const persisted = (channelId: string) => notifyChannelReadPersistedLocally({ channelId, serverId: SERVER, serverEpoch: 1, principalId: "user-me" });

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(Math.max(INBOX_BACKGROUND_REFRESH_INTERVAL_MS, ROW_REREAD_DELAY_MS) * 3);
}

const listReads = () => reads.filter((read) => read.ids === null);
const general = { channelId: "channel-general", channelName: "general", channelType: "channel" as const, lastActivityAt: "2026-11-01T00:00:00.000Z" };

for (const [name, inbox] of [
  ["no more rows follow", {}],
  ["more rows follow, its facet not listed (no row at all)", { hasMore: true }],
  ["more rows follow, every row of its facet loaded", { hasMore: true, groups: [...GROUPS, { ...general, count: 0 }] }],
] as const) {
  test(`a read of a conversation not listed reads nothing: ${name}`, async () => {
    reset({ inbox: inbox as never });
    try {
      served = [row()];
      persisted("channel-general");
      await settle();
      assert.deepEqual(reads, [], "no Activity read");
    } finally { restore(); }
  });
}

const refusals: Array<[string, () => void, string, string | undefined]> = [
  ["its facet has rows past the window", () => reset({ inbox: { hasMore: true, groups: [...GROUPS, { ...general, count: 2 }] } }), "not_listed", "row_loaded"],
  ["a thread whose channel is not known here", () => reset({ inbox: { hasMore: true } }), "not_listed", "row_parent_unknown"],
  ["the flag off", () => reset({ flagOn: false }), "flag_off", undefined],
  ["a filter on", () => reset({ inbox: { filter: "unread" } }), "not_settled", undefined],
];

for (const [name, setUp, refused, detail] of refusals) {
  test(`keeps the list re-read (read_persisted, ${refused}): ${name}`, async () => {
    setUp();
    try {
      served = [row()];
      persisted(name.startsWith("a thread") ? "thread-unknown" : "channel-general");
      await settle();
      // The first: a filtered view also sends its one-row `filter=all` total read with the same headers.
      assert.deepEqual(listReads().slice(0, 1).map(({ trigger, refused: r, detail: d }) => ({ trigger, refused: r, detail: d })), [{ trigger: "read_persisted", refused, detail }]);
    } finally { restore(); }
  });
}

test("a listed row: applied in place, no read (unchanged)", async () => {
  reset();
  try {
    served = [row()];
    persisted("channel-older");
    await settle();
    assert.deepEqual(reads, []);
  } finally { restore(); }
});

test("a followed thread not listed maps to its channel's facet: every row loaded, nothing read; rows past the window, the list is re-read", async () => {
  for (const [count, expected] of [[1, 0], [2, 1]] as const) {
    reset({ inbox: { hasMore: true, groups: [{ ...GROUPS[0]!, count }] } });
    try {
      useThreadStore.setState({ followedThreads: [{ threadChannelId: "thread-9", parentChannelId: "channel-older" }] } as never);
      persisted("thread-9");
      await settle();
      assert.equal(listReads().length, expected, `facet count ${count}`);
    } finally { restore(); }
  }
});

test("a DM not listed maps to its own facet", async () => {
  reset({ inbox: { hasMore: true, groups: [...GROUPS, { channelId: "dm-9", channelName: "bob", channelType: "dm", count: 1, lastActivityAt: "2026-11-01T00:00:00.000Z" }] } });
  try {
    useChannelStore.setState({ dmChannels: [{ id: "dm-9", name: "bob", type: "dm" }] as never });
    persisted("dm-9");
    await settle();
    assert.deepEqual(listReads().slice(0, 1).map(({ refused, detail }) => ({ refused, detail })), [{ refused: "not_listed", detail: "row_loaded" }]);
  } finally { restore(); }
});

test("a facet holding a row the frame put in uncounted: its count may be short, so the list is re-read", async () => {
  const thread = { kind: "thread", threadChannelId: "thread-uncounted", parentChannelId: "channel-general", unreadCount: 1, hasMention: false, lastActivityAt: "2026-11-11T11:00:00.000Z" } as unknown as InboxItem;
  reset({ inbox: { hasMore: true, items: [thread, row()], groups: [...GROUPS, { ...general, count: 1 }] } });
  try {
    noteUncertainFacet("channel-general");
    persisted("channel-general");
    await settle();
    assert.deepEqual(listReads().slice(0, 1).map(({ refused, detail }) => ({ refused, detail })), [{ refused: "not_listed", detail: "row_loaded" }]);
  } finally { restore(); }
});

test("the uncounted row left the list (a Done took it off the count): its facet still re-reads", async () => {
  // Server: X and R (past the window) = 2; here after a frame insert then a Done: count 1, X loaded.
  reset({ inbox: { hasMore: true, items: [row({ channelId: "channel-general", channelName: "general" }), row()], groups: [...GROUPS, { ...general, count: 1 }] } });
  try {
    noteUncertainFacet("channel-general");
    useThreadStore.setState({ followedThreads: [{ threadChannelId: "thread-r", parentChannelId: "channel-general" }] } as never);
    persisted("thread-r");
    await settle();
    assert.deepEqual(listReads().slice(0, 1).map(({ refused, detail }) => ({ refused, detail })), [{ refused: "not_listed", detail: "row_loaded" }]);
  } finally { restore(); }
});

/** #triage:#645: a list read in flight, answered when `release()` is called. */
function readInFlight() {
  let release: () => void = () => {};
  hold = new Promise<void>((resolve) => { release = resolve; });
  void useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "realtime_fallback" });
  return () => { hold = null; release(); };
}

test("#645: a read persisted while a list read is in flight waits for it, then reads nothing on the settled list", async () => {
  reset();
  try {
    served = [row()];
    const release = readInFlight();
    await vi.advanceTimersByTimeAsync(0);
    persisted("channel-general");
    await vi.advanceTimersByTimeAsync(0);
    release();
    await settle();
    await vi.advanceTimersByTimeAsync(READ_PERSISTED_WAIT_MS * 2); // past the fallback: the wait was settled, not given up
    assert.equal(listReads().length, 1, "only the read that was in flight");
  } finally { restore(); }
});

test("#645: decided again on the settled list: a facet with rows past the window re-reads, saying so (not_listed, not not_settled)", async () => {
  reset();
  try {
    served = [row()];
    servedHasMore = true;
    const release = readInFlight();
    await vi.advanceTimersByTimeAsync(0);
    servedGroups = [...GROUPS, { ...general, count: 2 }]; // the answer: channel-general has rows past the window
    persisted("channel-general");
    await vi.advanceTimersByTimeAsync(0);
    release();
    await settle();
    const after = listReads().slice(1);
    assert.deepEqual(after.map(({ trigger, refused, detail }) => ({ trigger, refused, detail })), [{ trigger: "read_persisted", refused: "not_listed", detail: "row_loaded" }]);
  } finally { restore(); }
});

test("#645: not settled with nothing in flight (the saved page): re-read at once, as before", async () => {
  reset({ inbox: { savedWindow: true } });
  try {
    served = [row()];
    persisted("channel-general");
    await settle();
    assert.deepEqual(listReads().map(({ trigger, refused }) => ({ trigger, refused })), [{ trigger: "read_persisted", refused: "not_settled" }]);
  } finally { restore(); }
});

test("#645: a wait still open after READ_PERSISTED_WAIT_MS re-reads as before", async () => {
  reset();
  try {
    served = [row()];
    const release = readInFlight();
    await vi.advanceTimersByTimeAsync(0);
    persisted("channel-general");
    await vi.advanceTimersByTimeAsync(READ_PERSISTED_WAIT_MS + 10);
    release(); // the read in flight answers only after the wait gave up
    await settle();
    assert.deepEqual(listReads().slice(1).map(({ trigger, refused }) => ({ trigger, refused })), [{ trigger: "read_persisted", refused: "not_settled" }]);
  } finally { hold = null; restore(); }
});

test("#645: the read in flight fails on a first load: still not settled, re-read as before (not_settled)", async () => {
  reset({ inbox: { loaded: false, loading: true, hasAcceptedWindow: false, items: [] } });
  try {
    let fail: () => void = () => {};
    const failing = new Promise<void>((_resolve, reject) => { fail = () => reject(new Error("unavailable")); });
    hold = failing;
    void useInboxStore.getState().loadInbox({ reset: true, reason: "initial" });
    await vi.advanceTimersByTimeAsync(0);
    persisted("channel-general");
    await vi.advanceTimersByTimeAsync(0);
    hold = null;
    fail();
    await settle();
    assert.deepEqual(listReads().slice(1).map(({ trigger, refused }) => ({ trigger, refused })), [{ trigger: "read_persisted", refused: "not_settled" }]);
  } finally { hold = null; restore(); }
});

test("#645: a server switch drops the waits: nothing is read for them", async () => {
  reset();
  try {
    served = [row()];
    const release = readInFlight();
    await vi.advanceTimersByTimeAsync(0);
    persisted("channel-general");
    triggerServerReset();
    release();
    await settle();
    await vi.advanceTimersByTimeAsync(READ_PERSISTED_WAIT_MS * 2);
    assert.equal(listReads().filter((read) => read.trigger === "read_persisted").length, 0);
  } finally { restore(); }
});
