/**
 * #raft-architecture:#67: a joint row's live count is not overwritten by the
 * list re-read its own live message asked for. The per-row position rule
 * does not take a joint conversation's live message (its seqs are in another
 * server's space), so the row is patched in place and that patch re-reads
 * the list (`patch_incomplete`). The answer, sent after the patch but before
 * the read model has the message, used to replace the count when its served
 * seq compared at or above the message's (unread → read; the loaded
 * messages' projection then made it unread again). The keep now goes by the
 * message itself: until the served row carries it (by id; a thread: or more
 * replies than it showed with it), or the 90 s bound passes, the row keeps
 * what the live message showed. Where a live message goes is by id, then by
 * the server's createdAt, never by seq (Tenny 9959d843, placeJointLiveMessage).
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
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

const { useInboxStore, requestInboxBackgroundRefresh, cancelInboxBackgroundRefresh } = await import("../src/store/inboxStore");
const { resetInPlaceDriftForTests } = await import("../src/store/inboxInPlaceUnread");
const { resetInboxRowPositionForTests } = await import("../src/store/inboxRowPosition");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { buildMainLayoutSocketBindings } = await import("../src/store/socketBridge");
const { resetServerFeatureFlagsForTests } = await import("../src/store/serverFeatureFlags");
const { __setActivityUnreadEmitterForTest } = await import("../src/utils/activityUnreadTrace");
const { __setStateTransitionEmitterForTest } = await import("../src/utils/stateTransitionTrace");
const { default: api } = await import("../src/api/client");
const { INBOX_RESET_MIN_GAP_MS } = await import("../src/store/inboxResetGate");
const { jointReadHoldForTests } = await import("../src/store/inboxJointLiveKeep");
const { requestRowReread } = await import("../src/store/inboxRowPosition");

const SERVER = "server-67";
const ME = "user-me";
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;
type ThreadItem = Extract<InboxItem, { kind: "thread" }>;

const at = (second: number) => `2026-12-10T08:06:${String(second).padStart(2, "0")}.000Z`;
/** A time: a second of the test minute, or an ISO time as given. */
type When = number | string | null;
const timeOf = (when: When) => (typeof when === "number" ? at(when) : when);

/** Joint channel J as served: its newest message `messageId` at display seq `seq`, `unread` unread. */
function jointRow(seq: string, messageId: string, second: When, unread: number): ChannelItem {
  return {
    kind: "channel", channelId: "channel-j", channelName: "shared", channelType: "joint",
    lastMessageId: messageId, latestActivitySeq: seq, lastMessageAt: timeOf(second), lastMessagePreview: messageId,
    lastMessageSenderType: "user", lastMessageSenderId: "user-2", lastMessageSenderName: "alice", senderAvatarUrl: null,
    unreadCount: unread, hasMention: false, firstUnreadMessageId: null, firstMentionMessageId: null,
    readStateLatestActivitySeq: null, doneFrontierSeq: seq,
  } as ChannelItem;
}

/** A thread under joint channel J, its newest reply `messageId` at seq `seq`. */
function jointThread(seq: string, messageId: string, second: When, unread: number, replyCount = 3): ThreadItem {
  return {
    kind: "thread", threadChannelId: "thread-j", parentMessageId: "parent-j", parentChannelId: "channel-j", parentChannelType: "joint",
    latestActivityMessageId: messageId, latestActivitySeq: seq, readStateLatestActivitySeq: null, doneFrontierSeq: seq,
    replyCount, unreadCount: unread, hasMention: false, firstUnreadMessageId: null, firstMentionMessageId: null, isFollowing: true,
    lastActivityAt: timeOf(second), lastReplyAt: timeOf(second),
  } as unknown as ThreadItem;
}

let served: InboxItem[] = [];
let reads: Array<{ ids: string | null; trigger: unknown; refused: unknown }> = [];
let flips: Array<{ source: unknown; direction: unknown }> = [];

function reset(items: InboxItem[]) {
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetInPlaceDriftForTests();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never, serverEpoch: 1 } as never);
  // Another channel is open, so a live message counts unread.
  useMessageStore.setState({ currentUserId: ME, currentChannelId: "channel-open", unreadCounts: {} });
  useInboxStore.setState({
    items, groups: [{ channelId: "channel-j", channelName: "shared", count: 1, unreadCount: 0, lastActivityAt: at(5) } as never], filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: items.length,
    totalUnreadCount: 0, activeUnreadCount: 0, hasAcceptedWindow: true, savedWindow: false,
  });
  served = [];
  reads = [];
  flips = [];
  __setActivityUnreadEmitterForTest((_name, attrs) => { flips.push({ source: attrs.source, direction: attrs.direction }); });
  api.post = (async () => ({ data: {}, headers: {} })) as typeof api.post;
  api.get = (async (url: string, config?: { params?: { ids?: string }; headers?: Record<string, string> }) => {
    if (url !== "/channels/inbox") return { data: {}, headers: {} };
    reads.push({ ids: config?.params?.ids ?? null, trigger: config?.headers?.["X-Raft-Fetch-Trigger"], refused: config?.headers?.["X-Raft-Fetch-Refused"] });
    return {
      headers: { "x-raft-inbox-backend": "rw_mv" },
      data: { items: served, totalCount: served.length, totalUnreadCount: 0, activeUnreadCount: 0, hasMore: false },
    };
  }) as typeof api.get;
  vi.useFakeTimers();
}

function restore() {
  api.get = originalGet;
  api.post = originalPost;
  vi.useRealTimers();
  __setActivityUnreadEmitterForTest(null);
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

/** A message in joint channel J (or, with `thread`, a reply in its thread) at `seq`, created at `second` (null: no time). */
function liveMessage(seq: number, second: When, thread = false): Message {
  return {
    id: thread ? `reply-${seq}` : `message-${seq}`, channelId: thread ? "thread-j" : "channel-j", seq, content: `m${seq}`,
    senderType: "user", senderId: "user-3", senderName: "bob", createdAt: timeOf(second),
    conversationContext: thread ? { channelType: "thread", parentChannelType: "joint" } : { channelType: "joint" },
  } as unknown as Message;
}

const row = (kind: "channel" | "thread") => useInboxStore.getState().items.find((item) => item.kind === kind) as ChannelItem | ThreadItem;
const toRead = () => flips.filter((flip) => flip.direction === "to_read");

/** The live message, then the list read it asks for (sent after the patch), answered with `served`. */
async function liveThenOwnListRead(message: Message, answer: InboxItem[]) {
  served = answer;
  socketHandler("message:new")(message);
  await vi.advanceTimersByTimeAsync(10);
}

test("a joint row keeps its live count over the list answer its message asked for, served at that seq without the message", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    // The view is a moment behind: the served row still has 700 as its newest message, with a display
    // seq that compares at the live message's own seq (the two are not one seq space).
    await liveThenOwnListRead(liveMessage(701, 6), [jointRow("701", "message-700", 5, 0)]);
    assert.deepEqual(reads, [{ ids: null, trigger: "message_new", refused: "patch_incomplete" }], "the per-row rule did not take it: the list is re-read");
    assert.equal(row("channel").unreadCount, 1, "the live message still counts");
    assert.equal((row("channel") as ChannelItem).lastMessageId, "message-701");
    assert.deepEqual(toRead(), [], "never shown read");
  } finally { restore(); }
});

test("a joint row keeps its live count over an answer whose seq compares higher but is behind", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    await liveThenOwnListRead(liveMessage(701, 6), [jointRow("9000", "message-700", 5, 0)]);
    assert.equal(row("channel").unreadCount, 1);
    assert.equal((row("channel") as ChannelItem).lastMessageId, "message-701");
    assert.deepEqual(toRead(), []);
  } finally { restore(); }
});

test("a joint row takes the answer once it carries the live message", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    await liveThenOwnListRead(liveMessage(701, 6), [jointRow("9001", "message-701", 6, 2)]);
    assert.equal(row("channel").unreadCount, 2, "the served row has the message: its count is the server's");
    assert.equal(row("channel").latestActivitySeq, "9001");
  } finally { restore(); }
});

test("a joint row takes an answer without the live message once the 90 s bound has passed", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    await liveThenOwnListRead(liveMessage(701, 6), [jointRow("9002", "message-702", 7, 3)]);
    assert.equal(row("channel").unreadCount, 1, "a newer message by time is not the live one: kept");
    assert.equal((row("channel") as ChannelItem).lastMessageId, "message-701");

    await vi.advanceTimersByTimeAsync(90_001);
    requestInboxBackgroundRefresh("thread_reply");
    await vi.advanceTimersByTimeAsync(10);
    assert.equal(row("channel").unreadCount, 3, "past the bound the answer is taken as it is");
    assert.equal((row("channel") as ChannelItem).lastMessageId, "message-702");
  } finally { restore(); }
});

test("a thread under a joint channel keeps its live count over an answer without the reply, its seq comparing higher", async () => {
  reset([jointThread("400", "reply-400", 5, 0)]);
  try {
    await liveThenOwnListRead(liveMessage(401, 6, true), [jointThread("9400", "reply-400", 5, 0)]);
    assert.deepEqual(reads, [{ ids: null, trigger: "message_new", refused: "patch_incomplete" }]);
    assert.equal(row("thread").unreadCount, 1, "the live reply still counts");
    assert.equal((row("thread") as ThreadItem).latestActivityMessageId, "reply-401");
    assert.deepEqual(toRead(), []);

    // Once the answer has the reply, it is taken.
    served = [jointThread("9401", "reply-401", 6, 1, 4)];
    await vi.advanceTimersByTimeAsync(60_000);
    requestInboxBackgroundRefresh("thread_reply");
    await vi.advanceTimersByTimeAsync(10);
    assert.equal(row("thread").latestActivitySeq, "9401");
    assert.equal(row("thread").unreadCount, 1);
  } finally { restore(); }
});

test("a thread under a joint channel takes an answer with more replies than it showed with the live one (the app's anchor)", async () => {
  reset([jointThread("400", "reply-400", 5, 0)]);
  try {
    // Shown with the live reply: 4 replies. The answer has 5 (a later one this tab did not get live).
    await liveThenOwnListRead(liveMessage(401, 6, true), [jointThread("9402", "reply-402", 7, 2, 5)]);
    assert.equal(row("thread").unreadCount, 2);
    assert.equal((row("thread") as ThreadItem).latestActivityMessageId, "reply-402");
  } finally { restore(); }
});

test("a joint row read here stays read over a list answer that has the message but not the read (AndyLok #67 ac9589e7)", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    await liveThenOwnListRead(liveMessage(701, 6), [jointRow("700", "message-700", 5, 0)]);
    assert.equal(row("channel").unreadCount, 1);
    // The open conversation reads it here (local_read).
    useInboxStore.getState().clearReadForChannel("channel-j");
    assert.equal(row("channel").unreadCount, 0);
    assert.equal(jointReadHoldForTests("channel:channel-j"), "message-701", "held read at the message read, by id");
    // The read model has the message now, but not the read yet.
    served = [jointRow("701", "message-701", 6, 1)];
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS);
    void useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    assert.equal(row("channel").unreadCount, 0, "the read is not undone");
    assert.equal(jointReadHoldForTests("channel:channel-j"), "message-701", "the answer without the read leaves the hold");
    assert.deepEqual(flips.map((flip) => flip.direction), ["to_unread", "to_read"], "never unread again");

    // A newer message than the one read is unread, as served.
    served = [jointRow("702", "message-702", 8, 1)];
    void useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    assert.equal(row("channel").unreadCount, 1);
    assert.equal(jointReadHoldForTests("channel:channel-j"), null, "a newer message ends the hold");
  } finally { restore(); }
});

test("a thread under a joint channel read here stays read over an answer without the read", async () => {
  reset([jointThread("400", "reply-400", 5, 0)]);
  try {
    await liveThenOwnListRead(liveMessage(401, 6, true), [jointThread("400", "reply-400", 5, 0)]);
    assert.equal(row("thread").unreadCount, 1);
    useInboxStore.getState().clearReadForChannel("thread-j");
    assert.equal(row("thread").unreadCount, 0);
    served = [jointThread("401", "reply-401", 6, 1, 4)];
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS);
    void useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    assert.equal(row("thread").unreadCount, 0, "the read is not undone");
  } finally { restore(); }
});

test("a joint row places a live message by id, then by createdAt, never by seq (Tenny #67 9959d843)", async () => {
  reset([jointRow("9000", "message-700", 5, 0)]);
  try {
    // Its served seq (9000) is in another space: the new message's 701 compares below it, and it is newer by createdAt: applied.
    await liveThenOwnListRead(liveMessage(701, 6), [jointRow("9000", "message-700", 5, 0)]);
    assert.notEqual(reads[0]?.refused, "not_newer", "never refused by seq");
    assert.equal(row("channel").unreadCount, 1, "the live message counts");
    assert.equal((row("channel") as ChannelItem).lastMessageId, "message-701");
    // The same message again, its seq now comparing past everything: a duplicate by id, dropped.
    socketHandler("message:new")({ ...liveMessage(99_999, 6), id: "message-701" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    assert.equal(row("channel").unreadCount, 1, "dropped by id, not by seq");
    // A different message at the row's time, an older one, or one without a time: not patched, the list re-read decides.
    for (const [seq, when] of [[702, 6], [703, 4], [704, null]] as const) {
      reads = [];
      await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
      socketHandler("message:new")(liveMessage(seq, when));
      await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
      assert.deepEqual(reads.map((read) => read.refused), ["not_newer"], `message ${seq} (${String(when)}): re-read`);
      assert.equal(row("channel").unreadCount, 1, `message ${seq}: no +1`);
      assert.equal((row("channel") as ChannelItem).lastMessageId, "message-701", `message ${seq}: not patched`);
    }
  } finally { restore(); }
  reset([jointThread("9400", "reply-400", 5, 0)]);
  try {
    await liveThenOwnListRead(liveMessage(401, 6, true), [jointThread("9400", "reply-400", 5, 0)]);
    assert.notEqual(reads[0]?.refused, "not_newer");
    assert.equal(row("thread").unreadCount, 1);
    assert.equal((row("thread") as ThreadItem).latestActivityMessageId, "reply-401");
    reads = [];
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    socketHandler("message:new")(liveMessage(402, 6, true));
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    assert.deepEqual(reads.map((read) => read.refused), ["not_newer"], "a reply at the row's time: re-read");
    assert.equal(row("thread").unreadCount, 1);
  } finally { restore(); }
});

test("a joint row read here: the read hold lifts after the 90 s bound", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    await liveThenOwnListRead(liveMessage(701, 6), [jointRow("700", "message-700", 5, 0)]);
    useInboxStore.getState().clearReadForChannel("channel-j");
    served = [jointRow("701", "message-701", 6, 1)];
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS);
    void useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    assert.equal(row("channel").unreadCount, 0, "held read");
    // An answer at an older message (by time) keeps the hold too.
    served = [jointRow("700", "message-700", 5, 1)];
    void useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    assert.equal(row("channel").unreadCount, 0, "an older message's answer: still held");
    assert.equal(jointReadHoldForTests("channel:channel-j"), "message-701");
    await vi.advanceTimersByTimeAsync(90_001);
    served = [jointRow("701", "message-701", 6, 1)];
    void useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    assert.equal(row("channel").unreadCount, 1, "past the bound the answer is taken");
    assert.equal(jointReadHoldForTests("channel:channel-j"), null);
  } finally { restore(); }
});

test("a joint row read here at a message of unknown time stays held over an answer with another message (shared rule: unknown is not newer)", async () => {
  reset([jointRow("701", "message-701", null, 1)]);
  try {
    useInboxStore.getState().clearReadForChannel("channel-j");
    assert.equal(row("channel").unreadCount, 0);
    assert.equal(jointReadHoldForTests("channel:channel-j"), "message-701");
    // A lagging answer at another (older) message, still unread: the read time is unknown, so it is not newer.
    served = [jointRow("700", "message-700", 5, 1)];
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS);
    void useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    assert.equal(row("channel").unreadCount, 0, "still held read");
    assert.equal(jointReadHoldForTests("channel:channel-j"), "message-701");
  } finally { restore(); }
});

test("a joint row's own re-read (task_waiting, row_undone) without the live message keeps the live count", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    await liveThenOwnListRead(liveMessage(701, 6), [jointRow("700", "message-700", 5, 0)]);
    assert.equal(row("channel").unreadCount, 1);
    reads = [];
    served = [jointRow("9000", "message-700", 5, 0)];
    requestRowReread("channel-j", "row_undone");
    await vi.advanceTimersByTimeAsync(5_000);
    assert.equal(reads.filter((read) => read.ids === "channel-j").length, 1, "the row itself was read");
    assert.equal(row("channel").unreadCount, 1, "kept: the answer has no live message");
    assert.equal((row("channel") as ChannelItem).lastMessageId, "message-701");
    served = [jointRow("9001", "message-701", 6, 2)];
    requestRowReread("channel-j", "row_undone");
    await vi.advanceTimersByTimeAsync(5_000);
    assert.equal(row("channel").unreadCount, 2, "the answer with the message is taken");
  } finally { restore(); }
  reset([jointThread("400", "reply-400", 5, 0)]);
  try {
    await liveThenOwnListRead(liveMessage(401, 6, true), [jointThread("400", "reply-400", 5, 0)]);
    assert.equal(row("thread").unreadCount, 1);
    served = [jointThread("9400", "reply-400", 5, 0)];
    requestRowReread("thread-j", "task_waiting");
    await vi.advanceTimersByTimeAsync(5_000);
    assert.equal(row("thread").unreadCount, 1, "kept: the answer has no live reply");
    assert.equal((row("thread") as ThreadItem).latestActivityMessageId, "reply-401");
  } finally { restore(); }
});

test("a clear by a row re-read carries the answered row as served: unread, seq, last message id, read cursor, backend (Tenny #67 23926322, 2cd8063c, 5ddcd14f)", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  const details: string[] = [];
  __setStateTransitionEmitterForTest(((_name: string, attrs: { key: { event: string }; meta: { outcomeDetail: string } }) => {
    if (attrs.key.event === "activity:unread_flip") details.push(attrs.meta.outcomeDetail);
  }) as never);
  try {
    await liveThenOwnListRead(liveMessage(701, 6), [jointRow("700", "message-700", 5, 0)]);
    assert.equal(row("channel").unreadCount, 1);
    details.length = 0;
    // Served with its read cursor: the clear carries it (Tenny #67 2cd8063c).
    served = [{ ...jointRow("9001", "message-701", 6, 0), readState: { kind: "present", readStateVersion: 3, maxReadSeq: "9001", latestActivity: null } } as InboxItem];
    requestRowReread("channel-j", "row_undone");
    await vi.advanceTimersByTimeAsync(5_000);
    assert.equal(row("channel").unreadCount, 0);
    assert.deepEqual(details, ["direction=to_read;source=background_reread;cause=newer_activity;joint=1;row_kind=channel;seq_changed=latest;lowered_by_projection_covered_seq=-;answered_unread_count=0;answered_seq=9001;answered_last_message_id=message-701;answered_max_read_seq=9001;answered_read_state_version=3;answered_materialized_read_seq=-;answered_backend=rw_mv"]);
  } finally {
    __setStateTransitionEmitterForTest(null);
    restore();
  }
});

test("a joint thread's keep ends once an answer has the reply; a later answer without it is taken as it is", async () => {
  reset([jointThread("400", "reply-400", 5, 0)]);
  try {
    await liveThenOwnListRead(liveMessage(401, 6, true), [jointThread("400", "reply-400", 5, 0)]);
    served = [jointThread("9401", "reply-401", 6, 1, 4)];
    void useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    assert.equal((row("thread") as ThreadItem).latestActivityMessageId, "reply-401");
    // The reply deleted: the answer is back at 400 with 3 replies. No live reply since: not kept.
    served = [jointThread("9402", "reply-400", 5, 0, 3)];
    void useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "realtime_fallback" });
    await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
    assert.equal((row("thread") as ThreadItem).latestActivityMessageId, "reply-400", "the keep is armed by a live reply only");
    assert.equal(row("thread").unreadCount, 0);
  } finally { restore(); }
});

test("a joint thread kept over a lagging answer keeps its count only where the live reply patched it", async () => {
  // Shown with an @ the live reply did not bring: the answer's unread fields stand (not the row's).
  reset([{ ...jointThread("400", "reply-400", 5, 2), hasMention: true } as ThreadItem]);
  try {
    // The viewer's own reply (from another tab): it does not count.
    await liveThenOwnListRead({ ...liveMessage(401, 6, true), senderId: ME } as Message, [jointThread("9400", "reply-400", 5, 0)]);
    assert.equal((row("thread") as ThreadItem).latestActivityMessageId, "reply-401", "kept at the live reply");
    assert.equal(row("thread").unreadCount, 0, "its count is the answer's: the live reply patched none");
    assert.equal(row("thread").hasMention, false);
  } finally { restore(); }
});

/**
 * The shared joint_live contract cases (packages/shared/contract-cases/activity-row/,
 * README "The joint live rule"), driven through this store: a case's row is joint
 * channel J (a thread under it when the row has a replyCount), a liveMessage is a
 * `message:new` (its own list read answered with what was served last; a re-read is
 * one refused `not_newer`), an answer is a list read (loadInbox), a localRead is the
 * open conversation's read (clearReadForChannel), `wait` moves the clock. Message times
 * are the case's (messageAt, createdAt). A live message that does not count (`counts`
 * false or null) is the viewer's own (from another tab): web's predicate does not count
 * it. Web has no knownGaps entry: every joint_live case runs here.
 */
type JointCaseRow = { unreadCount: number; hasMention: boolean; mentionOnly: boolean; position: string | null; messageId: string; messageAt: string | null; replyCount?: number };
type JointCase = {
  id: string; rule: string; status: string; knownGaps?: { client: string }[];
  given: { row: JointCaseRow };
  steps: ({ act: "liveMessage"; seq: string; messageId: string; createdAt: string | null; counts: boolean | null; mentionsViewer: boolean } | { act: "answer"; row: JointCaseRow } | { act: "localRead"; seq: string; messageId?: string } | { act: "wait"; ms: number })[];
  checkpoints?: { afterStep: number; row?: Partial<JointCaseRow>; reread?: boolean }[];
  expect: { row: Partial<JointCaseRow>; reread?: boolean };
};

const casesDir = join(dirname(createRequire(import.meta.url).resolve("@botiverse/raft-shared/package.json")), "contract-cases", "activity-row", "cases");
const jointCases = readdirSync(casesDir).filter((name) => name.endsWith(".json")).sort()
  .map((name) => JSON.parse(readFileSync(join(casesDir, name), "utf8")) as JointCase)
  .filter((value) => value.rule === "joint_live");

const servedJoint = (caseRow: JointCaseRow): ChannelItem | ThreadItem => (caseRow.replyCount === undefined
  ? { ...jointRow(caseRow.position ?? "0", caseRow.messageId, caseRow.messageAt, caseRow.unreadCount), hasMention: caseRow.hasMention, mentionOnly: caseRow.mentionOnly } as ChannelItem
  : { ...jointThread(caseRow.position ?? "0", caseRow.messageId, caseRow.messageAt, caseRow.unreadCount, caseRow.replyCount), hasMention: caseRow.hasMention, mentionOnly: caseRow.mentionOnly } as ThreadItem);

function assertCaseRow(thread: boolean, expected: Partial<JointCaseRow>, where: string) {
  const shown = row(thread ? "thread" : "channel") as (ChannelItem | ThreadItem) & { mentionOnly?: boolean };
  const actual: JointCaseRow = {
    unreadCount: shown.unreadCount, hasMention: shown.hasMention, mentionOnly: shown.mentionOnly ?? false,
    position: shown.latestActivitySeq ?? null,
    messageId: (shown.kind === "thread" ? shown.latestActivityMessageId : shown.lastMessageId) ?? "",
    messageAt: (shown.kind === "thread" ? shown.lastActivityAt : shown.lastMessageAt) ?? null,
    ...(shown.kind === "thread" ? { replyCount: shown.replyCount } : {}),
  };
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, actual[key as keyof JointCaseRow]])), expected, where);
}

test("the shared joint_live contract cases exist", () => {
  assert.ok(jointCases.length > 0);
});

for (const contractCase of jointCases) {
  test(`contract case ${contractCase.id} (web's store)`, async () => {
    assert.equal(contractCase.status, "agreed");
    assert.equal(contractCase.knownGaps?.some((gap) => gap.client === "web") ?? false, false, "web runs every joint_live case");
    const thread = contractCase.given.row.replyCount !== undefined;
    reset([servedJoint(contractCase.given.row)]);
    try {
      served = [servedJoint(contractCase.given.row)];
      let reread = false;
      for (const [index, step] of contractCase.steps.entries()) {
        if (step.act === "wait") {
          await vi.advanceTimersByTimeAsync(step.ms);
        } else if (step.act === "localRead") {
          // The open conversation reads it here.
          useInboxStore.getState().clearReadForChannel(thread ? "thread-j" : "channel-j");
        } else if (step.act === "liveMessage") {
          assert.equal(step.mentionsViewer, false, "the store driver sends a message without a mention");
          const before = reads.length;
          // Not counted (false, or null: cannot be judged): the viewer's own message, which web does not count.
          const own = step.counts === true ? {} : { senderId: ME };
          socketHandler("message:new")({ ...liveMessage(Number(step.seq), step.createdAt, thread), id: step.messageId, ...own });
          await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
          reread ||= reads.slice(before).some((read) => read.refused === "not_newer");
        } else {
          // A list read (run after the reset gap if one has just started): the answer.
          served = [servedJoint(step.row)];
          const before = reads.length;
          void useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "realtime_fallback" });
          await vi.advanceTimersByTimeAsync(INBOX_RESET_MIN_GAP_MS + 10);
          assert.ok(reads.length > before, `step ${index + 1}: the answer was read`);
        }
        for (const checkpoint of contractCase.checkpoints ?? []) {
          if (checkpoint.afterStep !== index + 1) continue;
          if (checkpoint.row) assertCaseRow(thread, checkpoint.row, `after step ${index + 1}`);
          if (checkpoint.reread !== undefined) assert.equal(reread, checkpoint.reread, `reread after step ${index + 1}`);
        }
      }
      assertCaseRow(thread, contractCase.expect.row, "at the end");
      if (contractCase.expect.reread !== undefined) assert.equal(reread, contractCase.expect.reread, "reread at the end");
      const shownCounts = [...(contractCase.checkpoints ?? []).map((checkpoint) => checkpoint.row), contractCase.expect.row]
        .map((expected) => expected?.unreadCount).filter((count) => count !== undefined);
      if (shownCounts.every((count) => count > 0)) assert.deepEqual(toRead(), [], "never shown read");
    } finally { restore(); }
  });
}
