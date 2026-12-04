/**
 * #triage:#645: the person's own message with @mentions always re-read the
 * whole Activity list (`message_new`, `patch_incomplete`) on the grounds that
 * it "may add a mention_action row". The server produces no such rows, so it
 * is applied in place like any own message, on every device.
 */
import assert from "node:assert/strict";
import type { InboxItem } from "../src/store/inboxStore";
import type { Message } from "../src/store/messageStore";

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
const { buildMainLayoutSocketBindings } = await import("../src/store/socketBridge");
const { INBOX_MESSAGE_INPLACE_FLAG_KEY, INBOX_ROW_POSITION_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { default: api } = await import("../src/api/client");

const SERVER = "server-645";
const ME = "user-me";
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

function channelRow(): ChannelItem {
  return {
    kind: "channel", channelId: "channel-a", channelName: "general", channelType: "channel",
    lastMessageId: "message-100", latestActivitySeq: "100", doneFrontierSeq: "100", readStateLatestActivitySeq: "100",
    firstUnreadMessageId: null, firstMentionMessageId: null, lastMessageAt: "2026-11-26T08:00:00.000Z",
    lastMessagePreview: "m100", lastMessageSenderType: "user", lastMessageSenderId: "user-2", lastMessageSenderName: "alice",
    senderAvatarUrl: null, unreadCount: 0, hasMention: false,
  } as ChannelItem;
}

type Read = { ids: string | null; reason: unknown; trigger: unknown; refused: unknown };
let reads: Read[] = [];

function serve() {
  api.get = (async (url: string, config?: { params?: { ids?: string }; headers?: Record<string, string> }) => {
    if (url !== "/channels/inbox") return { data: {}, headers: {} };
    const headers = config?.headers ?? {};
    reads.push({ ids: config?.params?.ids ?? null, reason: headers["X-Raft-Fetch-Reason"], trigger: headers["X-Raft-Fetch-Trigger"], refused: headers["X-Raft-Fetch-Refused"] });
    return { headers: {}, data: { items: [], totalCount: 0, totalUnreadCount: 0, activeUnreadCount: 0, hasMore: false } };
  }) as typeof api.get;
}

function reset() {
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetInPlaceDriftForTests();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never, serverEpoch: 1 } as never);
  setServerFeatureFlagForTests(SERVER, INBOX_ROW_POSITION_FLAG_KEY, true);
  useMessageStore.setState({ currentUserId: ME, currentChannelId: "channel-open", unreadCounts: {}, channelMessages: {} });
  useInboxStore.setState({
    items: [channelRow()], groups: [{ channelId: "channel-a", channelName: "general", channelType: "channel", count: 1, lastActivityAt: "2026-11-26T08:00:00.000Z" }], filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: 1, totalUnreadCount: 0, activeUnreadCount: 0,
    hasAcceptedWindow: true, savedWindow: false,
  });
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

function messageNew(msg: Message): void {
  const binding = buildMainLayoutSocketBindings(
    { connected: true, emit() {}, on() {}, off() {}, onAny() {}, offAny() {}, disconnect() {}, connect() {} } as never,
    requestInboxBackgroundRefresh, async () => {}, () => {}, () => {},
  ).find((item) => item.event === "message:new");
  assert.ok(binding);
  (binding.handler as (payload: unknown) => void)(msg);
}

/** My own message mentioning an agent, as `message:new` carries it. */
const ownMention = (): Message => ({
  id: "message-101", channelId: "channel-a", seq: 101, content: "@bot look", senderType: "user", senderId: ME, senderName: "me",
  createdAt: "2026-11-26T08:00:01.000Z", mentions: [{ type: "agent", id: "agent-1", name: "bot" }],
} as Message);

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(Math.max(INBOX_BACKGROUND_REFRESH_INTERVAL_MS, ROW_REREAD_DELAY_MS) * 2);
}

const listReads = () => reads.filter((read) => read.ids === null);
const rowA = () => useInboxStore.getState().items.find((item) => (item as ChannelItem).channelId === "channel-a") as ChannelItem;


test("my own message with mentions (any device): applied in place, no list read", async () => {
  reset();
  try {
    messageNew(ownMention());
    await settle();
    assert.deepEqual(reads, [], "no list read, no row read");
    assert.equal(rowA().latestActivitySeq, "101");
    assert.equal(rowA().lastMessagePreview, "@bot look");
  } finally { restore(); }
});

test("my own message with mentions on an unread row: the row is read in place, no list read", async () => {
  reset();
  try {
    useInboxStore.setState({ items: [{ ...channelRow(), unreadCount: 2, firstUnreadMessageId: "message-99" }], totalUnreadCount: 2, activeUnreadCount: 2 });
    messageNew(ownMention());
    await settle();
    assert.deepEqual(listReads(), []);
    assert.equal(rowA().latestActivitySeq, "101");
    assert.equal(rowA().unreadCount, 0, "my send read the conversation");
  } finally { restore(); }
});

test("flag off, in-place messages on: the legacy patcher applies my own message with mentions too", async () => {
  reset();
  try {
    setServerFeatureFlagForTests(SERVER, INBOX_ROW_POSITION_FLAG_KEY, false);
    setServerFeatureFlagForTests(SERVER, INBOX_MESSAGE_INPLACE_FLAG_KEY, true);
    messageNew(ownMention());
    await settle();
    assert.deepEqual(listReads(), []);
    assert.equal(rowA().latestActivitySeq, "101");
  } finally { restore(); }
});

test("flag off, in-place messages off: re-reads as before (flag_off, not patch_incomplete)", async () => {
  reset();
  try {
    setServerFeatureFlagForTests(SERVER, INBOX_ROW_POSITION_FLAG_KEY, false);
    messageNew(ownMention());
    await settle();
    assert.deepEqual(listReads(), [{ ids: null, reason: "realtime_fallback", trigger: "message_new", refused: "flag_off" }]);
  } finally { restore(); }
});
