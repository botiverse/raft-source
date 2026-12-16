/**
 * An Activity row's @ is cleared here only by a read that covers its mention.
 * The server shows the @ while a mention sits past the read cursor, and a
 * read with a seq moves the cursor only to that seq. Before, every read in a
 * conversation cleared the row's @ whatever seq it carried, so a mention above
 * the loaded messages showed no @ here while the server kept it.
 */
import assert from "node:assert/strict";
import type { InboxItem } from "../src/store/inboxStore";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
  clear() { this.map.clear(); }
}
const storage = new MemoryStorage();
const locationShim = { pathname: "/", hash: "" };
Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true });
Object.defineProperty(globalThis, "location", { value: locationShim, configurable: true });
Object.defineProperty(globalThis, "window", {
  value: {
    localStorage: storage, sessionStorage: storage, location: locationShim,
    setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  },
  configurable: true,
});

const api = (await import("../src/api/client")).default;
const { useInboxStore } = await import("../src/store/inboxStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { useServerStore } = await import("../src/store/serverStore");
const { useThreadStore } = await import("../src/store/threadStore");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { conversationReadInboxItem, mentionNeedsReadOnOpen } = await import("../src/store/inboxItem");
const { readCoversMention } = await import("../src/store/inboxReadProjection");

const originalPost = api.post.bind(api);
const originalGet = api.get.bind(api);
// A conversation of its own per test: a read acked in one test is not another's read state.
let conversation = 0;
let CHANNEL = "channel-0";
let THREAD = "thread-0";

type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;
type ThreadItem = Extract<InboxItem, { kind: "thread" }>;

/** An unread channel row with an @. Its newest activity is seq 9; this tab has loaded through seq 5. */
function row(overrides: Partial<ChannelItem> = {}): ChannelItem {
  return {
    kind: "channel", channelId: CHANNEL, channelName: "general", channelType: "channel",
    lastMessageId: "m9", latestActivitySeq: "9", doneFrontierSeq: "9", readStateLatestActivitySeq: "9",
    firstUnreadMessageId: "m4", firstMentionMessageId: "m9",
    lastMessageAt: "2026-12-01T00:00:00.000Z", lastMessagePreview: "hello", lastMessageSenderType: "user",
    lastMessageSenderId: "user-2", lastMessageSenderName: "alice", senderAvatarUrl: null,
    unreadCount: 2, hasMention: true,
    ...overrides,
  } as ChannelItem;
}

function threadRow(overrides: Partial<ThreadItem> = {}): ThreadItem {
  return {
    kind: "thread", threadChannelId: THREAD, parentMessageId: "parent-1", parentChannelId: CHANNEL,
    latestActivityMessageId: "t9", latestActivitySeq: "9", readStateLatestActivitySeq: "9", replyCount: 3,
    unreadCount: 0, hasMention: true, firstUnreadMessageId: null, firstMentionMessageId: "t9", isFollowing: true,
    lastActivityAt: "2026-12-01T00:00:00.000Z", lastReplyAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as unknown as ThreadItem;
}

const loadedMessages = () => [1, 2, 3, 4, 5].map((seq) => ({
  id: `m${seq}`, seq, channelId: CHANNEL, senderType: "user", senderId: "user-2", senderName: "alice",
  content: "x", createdAt: "2026-12-01T00:00:00.000Z", messageType: "text",
}));

let posts: Array<{ url: string; body: unknown }> = [];

function list(items: InboxItem[]) {
  useInboxStore.setState({
    items, groups: [], filter: "all", channelFilterId: null, loading: false, loadingMore: false,
    hasMore: false, loaded: true, totalCount: items.length, totalUnreadCount: 2, activeUnreadCount: 2,
  });
}

/** The channel shown at its bottom with seqs 1..5 loaded. */
function openChannelAtBottom() {
  const loaded = loadedMessages();
  useMessageStore.setState({
    currentChannelId: CHANNEL, messages: loaded, channelMessages: { [CHANNEL]: loaded } as never,
    lastSeq: 5, isNearBottom: true, hasNewer: false, unreadCounts: { [CHANNEL]: 2 },
  } as never);
}

const listed = () => useInboxStore.getState().items[0] as ChannelItem;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const seqReads = () => posts.filter((post) => post.url === `/channels/${CHANNEL}/read`).map((post) => (post.body as { seq: number }).seq);

beforeEach(() => {
  storage.clear();
  posts = [];
  conversation += 1;
  [CHANNEL, THREAD] = [`channel-${conversation}`, `thread-${conversation}`];
  triggerServerReset();
  api.post = (async (url: string, body: unknown) => {
    posts.push({ url, body });
    return { data: url.endsWith("/read-all") ? { ok: true, seq: 9, readStateVersion: 2 } : { ok: true, maxReadSeq: 5, readStateVersion: 2 } };
  }) as typeof api.post;
  useServerStore.setState({ current: { id: "server-1" } as never, serverEpoch: 1 } as never);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useMessageStore.setState({ currentUserId: "viewer-1" });
  useThreadStore.setState(useThreadStore.getInitialState(), true);
});

afterEach(() => {
  api.post = originalPost;
  api.get = originalGet;
});

test("a read below the mention's seq clears the count and keeps the @ and its jump target", async () => {
  list([row()]);
  openChannelAtBottom();
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  assert.deepEqual(seqReads(), [5], "the read sent stops at the newest loaded message");
  assert.equal(listed().unreadCount, 0);
  assert.equal(listed().firstUnreadMessageId, null);
  assert.equal(listed().hasMention, true, "the mention (seq 9) is past the read: the server still shows the @");
  assert.equal(listed().firstMentionMessageId, "m9");
});

test("a conversation read whose receipt stops below the mention keeps the @; one that reaches it clears it", async () => {
  const receiptThrough = async (maxReadSeq: number, readStateVersion: number) => {
    api.post = (async (url: string, body: unknown) => {
      posts.push({ url, body });
      return { data: { serverId: "server-1", scopes: [{ scopeId: CHANNEL, maxReadSeq, readStateVersion }] } };
    }) as typeof api.post;
    await useMessageStore.getState().markConversationRead(CHANNEL);
  };
  useMessageStore.setState({ loadUnreadCounts: async () => {} } as never);
  useThreadStore.setState({ loadFollowedThreads: async () => {} } as never);
  list([row()]);
  await receiptThrough(5, 2);
  assert.equal(listed().unreadCount, 0);
  assert.equal(listed().hasMention, true, "the receipt reached seq 5, the mention is seq 9");
  assert.equal(listed().firstMentionMessageId, "m9");
  await receiptThrough(9, 3);
  assert.equal(listed().hasMention, false, "the receipt reached the mention");
});

test("a read at or above the mention's seq clears the @", () => {
  // The mention's own message is loaded, at seq 5.
  list([row({ firstMentionMessageId: "m5" })]);
  openChannelAtBottom();
  useMessageStore.getState().markCurrentChannelRead();
  assert.equal(listed().hasMention, false);
  assert.equal(listed().firstMentionMessageId, null);
  assert.equal(listed().unreadCount, 0);

  // The mention's message is older than the loaded page: the read reaches the row's newest activity.
  list([row({ firstMentionMessageId: "m0", lastMessageId: "m5", latestActivitySeq: "5", readStateLatestActivitySeq: "5" })]);
  useMessageStore.getState().markCurrentChannelRead();
  assert.equal(listed().hasMention, false);
});

test("a read-all clears the @ whatever is loaded", async () => {
  list([row()]);
  openChannelAtBottom();
  await useMessageStore.getState().markRead(CHANNEL);
  assert.ok(posts.some((post) => post.url === `/channels/${CHANNEL}/read-all`));
  assert.equal(listed().hasMention, false);
  assert.equal(listed().firstMentionMessageId, null);
  assert.equal(listed().unreadCount, 0);
});

test("a thread's read-all clears its row's @ with nothing loaded", () => {
  list([threadRow()]);
  useThreadStore.getState().clearThreadUnread(THREAD, null);
  assert.equal((useInboxStore.getState().items[0] as ThreadItem).hasMention, false);
});

test("opening a channel at its bottom keeps the @ until its read is sent, then clears it", async () => {
  // The @ is on the newest message, which the opened page loads.
  list([row({ firstMentionMessageId: "m5", lastMessageId: "m5", latestActivitySeq: "5", readStateLatestActivitySeq: "5" })]);
  let answer: (value: unknown) => void = () => {};
  api.get = ((url: string) => (url.startsWith(`/messages/channel/${CHANNEL}`)
    ? new Promise<unknown>((resolve) => { answer = resolve; })
    : Promise.resolve({ data: [], headers: {} }))) as typeof api.get;
  const opened = useMessageStore.getState().loadMessages(CHANNEL);
  await settle();
  assert.equal(seqReads().length, 0, "no read has been sent yet");
  assert.equal(listed().unreadCount, 0, "the count clears on opening, as before");
  assert.equal(listed().hasMention, true, "no read covers the @ yet");
  assert.equal(listed().firstMentionMessageId, "m5");
  answer({ data: { messages: loadedMessages() }, headers: {} });
  await opened;
  await settle();
  assert.deepEqual(seqReads(), [5]);
  assert.equal(listed().hasMention, false, "the read through the newest message covers it");
  assert.equal(listed().firstMentionMessageId, null);
});

test("an opened channel whose page ends below the mention keeps the @", async () => {
  list([row()]);
  api.get = (async (url: string) => (url.startsWith(`/messages/channel/${CHANNEL}`)
    ? { data: { messages: loadedMessages() }, headers: {} }
    : { data: [], headers: {} })) as typeof api.get;
  await useMessageStore.getState().loadMessages(CHANNEL);
  await settle();
  assert.deepEqual(seqReads(), [5]);
  assert.equal(listed().unreadCount, 0);
  assert.equal(listed().hasMention, true);
});

test("a channel row with an @ and no unread sends a read-all when it is read from Activity", async () => {
  const item = row({ unreadCount: 0, firstUnreadMessageId: null });
  list([item]);
  assert.equal(mentionNeedsReadOnOpen(item), true);
  await useInboxStore.getState().markRead(item);
  assert.deepEqual(posts.map((post) => post.url), [`/channels/${CHANNEL}/read-all`]);
  assert.equal(listed().hasMention, false);
});

test("which rows opening reads for their @ alone", () => {
  assert.equal(mentionNeedsReadOnOpen(row()), false, "an unread row is read for its count");
  assert.equal(mentionNeedsReadOnOpen(row({ unreadCount: 0 })), false, "a mention-only row keeps its @ until Done");
  assert.equal(mentionNeedsReadOnOpen(row({ unreadCount: 0, firstUnreadMessageId: null, hasMention: false })), false);
  assert.equal(mentionNeedsReadOnOpen(threadRow()), false, "a thread's panel reads all of it on opening");
});

test("readCoversMention: the mention's own seq decides, else the row's newest activity in its own seq domain", () => {
  const seqOf = (known: Record<string, number>) => (id: string) => known[id] ?? null;
  assert.equal(readCoversMention(row(), undefined), true, "a read-all covers everything");
  assert.equal(readCoversMention(row(), 0), false, "no read sent covers nothing");
  assert.equal(readCoversMention(row(), 8, seqOf({ m9: 9 })), false);
  assert.equal(readCoversMention(row(), 9, seqOf({ m9: 9 })), true);
  assert.equal(readCoversMention(row({ readStateLatestActivitySeq: "5" }), 8, seqOf({ m9: 9 })), false, "a loaded mention past the read is not covered, whatever the row's seq says");
  assert.equal(readCoversMention(row(), 8), false, "below the newest activity");
  assert.equal(readCoversMention(row(), 9), true);
  assert.equal(readCoversMention(row({ readStateLatestActivitySeq: null }), 100), false, "nothing known keeps the @");
  // A thread with no reply shows its parent channel's seq, which says nothing about the thread's own.
  assert.equal(readCoversMention(threadRow({ replyCount: 0, readStateLatestActivitySeq: null, latestActivitySeq: "3" }), 4), false);
});

test("conversationReadInboxItem with an uncovered @: the count goes, the @ stays; nothing left to clear is no change", () => {
  const partly = conversationReadInboxItem(row(), false) as ChannelItem;
  assert.deepEqual([partly.unreadCount, partly.firstUnreadMessageId, partly.hasMention, partly.firstMentionMessageId], [0, null, true, "m9"]);
  assert.equal(conversationReadInboxItem(partly, false), null);
  const read = conversationReadInboxItem(partly) as ChannelItem;
  assert.deepEqual([read.hasMention, read.firstMentionMessageId], [false, null]);
});
