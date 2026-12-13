/**
 * #triage:#656: a Done row this tab wrote that the list shows again AFTER the
 * write (past the hold the write arms) is reported once as
 * slock.activity.item_reappeared, with why: a new message, an undo from another
 * tab or device, a list re-read listing it again, or unknown. Tracing only:
 * every case asserts the list is what it was without the trace.
 */
import assert from "node:assert/strict";
import { AxiosError } from "axios";
import type { InboxItem } from "../src/store/inboxStore";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true });

const { useInboxStore, getInboxItemKey, INBOX_LOCAL_MUTATION_HOLD_MS } = await import("../src/store/inboxStore");
const { INBOX_DONE_FRONTIER_HOLD_MS, INBOX_DONE_FRONTIER_WRITE_HOLD_MS } = await import("../src/store/inboxDoneFrontierHold");
const { MAX_COMMITTED_DONES, inboxDoneMarkerOnlyCaughtUp, noteInboxDoneCommitted, noteInboxDoneRow, reportInboxDoneRowsReappeared } = await import("../src/store/inboxDoneRows");

/** markDone's two notes for a held Done whose write succeeded. */
function written(row: ChannelItem) {
  noteInboxDoneRow(getInboxItemKey(row), row, row, Date.now(), "marker");
  noteInboxDoneCommitted(getInboxItemKey(row), row);
}
const { handleActivityDoneUpdated } = await import("../src/store/inboxDoneEvent");
const { withInboxUnreadSource } = await import("../src/store/inboxUnreadFlipTrace");
const { __setActivityDoneEmitterForTest } = await import("../src/utils/activityDoneTrace");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { default: api } = await import("../src/api/client");

const originalPost = api.post.bind(api);
const originalGet = api.get.bind(api);

const S1 = "100";

type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

function makeChannelItem(overrides: Partial<ChannelItem> = {}): ChannelItem {
  const base = {
    kind: "channel",
    channelId: "channel-5690",
    channelName: "general",
    channelType: "channel",
    lastMessageId: "message-1",
    latestActivitySeq: S1,
    firstUnreadMessageId: null,
    firstMentionMessageId: null,
    lastMessageAt: "2026-07-30T00:00:00.000Z",
    lastMessagePreview: "hello",
    lastMessageSenderType: "user",
    lastMessageSenderId: "user-2",
    lastMessageSenderName: "alice",
    unreadCount: 0,
    hasMention: false,
    ...overrides,
  };
  return {
    ...base,
    doneFrontierSeq: overrides.doneFrontierSeq === undefined
      ? base.latestActivitySeq
      : overrides.doneFrontierSeq,
    readStateLatestActivitySeq: base.latestActivitySeq,
  } as ChannelItem;
}

function resetInbox(items: InboxItem[] = []) {
  triggerServerReset();
  // loadInbox is server-scoped: a real load always has a current server, and
  // #632 C1 folds the authority union under THAT identity. Without it the
  // adapter correctly reports "no identity" and yields no marker.
  useServerStore.setState({ current: { id: "server-1" } as never, serverEpoch: 1 } as never);
  useInboxStore.setState({
    items,
    groups: [],
    filter: "all",
    channelFilterId: null,
    loading: false,
    loadingMore: false,
    hasMore: false,
    loaded: true,
    totalCount: items.length,
    totalUnreadCount: items.reduce((sum, i) => sum + i.unreadCount, 0),
    activeUnreadCount: items.reduce((sum, i) => sum + i.unreadCount, 0),
    scrollTop: 0,
    focusedItemKey: null,
  });
}

function restoreApi() { api.post = originalPost; api.get = originalGet; }

async function flushPromises() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

/** Serve a fixed payload from the Activity list endpoint. */
function serveItems(items: InboxItem[]) {
  api.get = (async () => ({
    data: {
      // A real server payload carries the readState union; loadInbox folds it
      // through the adapter and normalises the frontier onto each row. Serving
      // rows without it would model an exit that does not emit the union.
      items: items.map((item) => ({
        ...item,
        readState: {
          kind: "present",
          readStateVersion: 1,
          maxReadSeq: "0",
          latestActivity: (item as { readStateLatestActivitySeq?: string | null }).readStateLatestActivitySeq
            ? { messageId: "m", seq: (item as { readStateLatestActivitySeq?: string }).readStateLatestActivitySeq }
            : null,
        },
      })),
      totalCount: items.length,
      totalUnreadCount: items.reduce((sum, i) => sum + i.unreadCount, 0),
      hasMore: false,
    },
  })) as typeof api.get;
}

function visibleKeys(): string[] {
  return useInboxStore.getState().items.map((i) => getInboxItemKey(i));
}


let emitted: Array<{ name: string; attrs: Record<string, unknown> }> = [];
// The clock keeps running (the store's waits need it to); `advance` jumps it.
const realNow = Date.now.bind(Date);
let offset = 0;
const clock = () => realNow() + offset;
function advance(ms: number) {
  offset += ms;
}
beforeEach(() => {
  emitted = [];
  offset = 0;
  vi.spyOn(Date, "now").mockImplementation(clock);
  api.post = (async () => ({ data: { ok: true } })) as typeof api.post;
  __setActivityDoneEmitterForTest((name, attrs) => emitted.push({ name, attrs }));
});
afterEach(() => {
  __setActivityDoneEmitterForTest(null);
  vi.restoreAllMocks();
  restoreApi();
  resetInbox();
});

const reappeared = () => emitted.filter((event) => event.name === "slock.activity.item_reappeared").map((event) => event.attrs);

/** An unread row, Done in this tab 500 ms after it showed; the write succeeds and the re-read no longer lists it. */
async function doneAndCommitted(row = makeChannelItem({ unreadCount: 1 })) {
  serveItems([]);
  resetInbox([row]);
  await useInboxStore.getState().markDone(row, { accepted: row, clickedAtMs: clock() - 500 });
  await flushPromises();
  assert.deepEqual(visibleKeys(), []);
  assert.deepEqual(reappeared(), [], "nothing reported while the Done holds");
  return row;
}

test("a later list re-read listing the Done row again with no newer activity is after_commit_sync_reread", async () => {
  const row = await doneAndCommitted();
  advance(INBOX_LOCAL_MUTATION_HOLD_MS + 1_000); // the hold has lapsed; the server still lists it
  serveItems([row]);
  await useInboxStore.getState().refreshInbox();
  await flushPromises();

  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)], "the list shows what the server sent");
  assert.deepEqual(reappeared(), [{
    cause: "after_commit_sync_reread",
    row_kind: "channel",
    was_unread_at_click: true,
    ms_since_click: reappeared()[0]?.ms_since_click,
    seq_changed: "none",
    held: true,
    hold: "marker",
  }]);
  const ms = reappeared()[0]!.ms_since_click as number;
  assert.ok(ms >= INBOX_LOCAL_MUTATION_HOLD_MS + 1_500 && ms < INBOX_LOCAL_MUTATION_HOLD_MS + 60_000, `ms_since_click is from the press: ${ms}`);

  // Once per Done: the next re-read of the listed row says nothing.
  await useInboxStore.getState().refreshInbox();
  await flushPromises();
  assert.equal(reappeared().length, 1);
});

test("a new message after the Done position is after_commit_new_message", async () => {
  const row = await doneAndCommitted();
  advance(INBOX_LOCAL_MUTATION_HOLD_MS + 1_000);
  const newer = makeChannelItem({ latestActivitySeq: "102", lastMessageId: "message-102", unreadCount: 1 });
  serveItems([newer]);
  await useInboxStore.getState().refreshInbox();
  await flushPromises();

  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);
  assert.equal(reappeared().length, 1);
  assert.equal(reappeared()[0]!.cause, "after_commit_new_message");
  assert.equal(reappeared()[0]!.seq_changed, "both");
});

test("activity_done:updated undoing the Done from another device is after_commit_other_device", async () => {
  const row = await doneAndCommitted();
  handleActivityDoneUpdated({ serverId: "server-1", rowKind: "channel", rowId: row.channelId, done: false, position: null });
  serveItems([row]);
  await useInboxStore.getState().refreshInbox(); // still inside the hold's 90 s: only the undo let it through
  await flushPromises();

  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);
  assert.equal(reappeared().length, 1);
  assert.equal(reappeared()[0]!.cause, "after_commit_other_device");
  assert.equal(reappeared()[0]!.seq_changed, "none");
});

test("a change nobody tagged listing the row is unknown; the person's own Mark as Unread / Read is not reported", async () => {
  const row = await doneAndCommitted();
  useInboxStore.setState({ items: [row] });
  assert.deepEqual(reappeared().map((attrs) => attrs.cause), ["unknown"]);

  const other = makeChannelItem({ channelId: "channel-other", unreadCount: 1 });
  emitted = [];
  await doneAndCommitted(other);
  withInboxUnreadSource("user_action", () => useInboxStore.setState({ items: [other] }));
  assert.deepEqual(reappeared(), []);
});

test("a hold lifted by a newer marker is reported once, as before (suppression_marker_newer)", async () => {
  const row = makeChannelItem({ unreadCount: 1 });
  const newer = { ...makeChannelItem({ latestActivitySeq: "102", unreadCount: 2 }) } as ChannelItem;
  serveItems([newer]);
  resetInbox([row]);
  await useInboxStore.getState().markDone(row, { accepted: row, clickedAtMs: clock() });
  await flushPromises();

  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);
  assert.deepEqual(reappeared().map((attrs) => attrs.cause), ["suppression_marker_newer"]);
});

test("a failed write remembers nothing past done_failed", async () => {
  const row = makeChannelItem({ unreadCount: 1 });
  api.post = (async () => { throw new Error("boom"); }) as typeof api.post;
  serveItems([row]);
  resetInbox([row]);
  await useInboxStore.getState().markDone(row, { accepted: row, clickedAtMs: clock() });
  await flushPromises();
  advance(INBOX_LOCAL_MUTATION_HOLD_MS + 1_000);
  await useInboxStore.getState().refreshInbox();
  await flushPromises();

  assert.deepEqual(reappeared().map((attrs) => attrs.cause), ["done_failed"]);
});

/** `POST /channels/inbox/done` refusing a chat that is gone (a deleted DM, #triage:#682). */
function chatNotFound(): Error {
  return new AxiosError("Request failed with status code 404", "ERR_BAD_REQUEST", undefined, undefined, {
    status: 404, statusText: "Not Found", headers: {}, config: {} as never, data: { error: "Chat not found" },
  } as never);
}

test("a 404 from inbox/done (the chat is gone) keeps the row off the list and is not done_failed (#triage:#682)", async () => {
  const row = makeChannelItem({ kind: "dm", channelType: "dm", unreadCount: 1 } as Partial<ChannelItem>);
  api.post = (async () => { throw chatNotFound(); }) as typeof api.post;
  // The list read right after still serves the deleted DM (a lagging view).
  serveItems([row]);
  resetInbox([row]);
  await useInboxStore.getState().markDone(row, { accepted: row, clickedAtMs: clock() });
  await flushPromises();
  assert.deepEqual(visibleKeys(), [], "not put back");
  assert.deepEqual(reappeared(), []);
});

test("any other Done failure still puts the row back (done_failed)", async () => {
  const row = makeChannelItem({ unreadCount: 1 });
  api.post = (async () => {
    throw new AxiosError("Request failed with status code 500", "ERR_BAD_RESPONSE", undefined, undefined, {
      status: 500, statusText: "Server Error", headers: {}, config: {} as never, data: {},
    } as never);
  }) as typeof api.post;
  serveItems([row]);
  resetInbox([row]);
  await useInboxStore.getState().markDone(row, { accepted: row, clickedAtMs: clock() });
  await flushPromises();
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);
  assert.deepEqual(reappeared().map((attrs) => attrs.cause), ["done_failed"]);
});

test("only the newest MAX_COMMITTED_DONES written Dones are remembered", () => {
  resetInbox([]);
  const rows = Array.from({ length: MAX_COMMITTED_DONES + 1 }, (_, i) => makeChannelItem({ channelId: `channel-${i}` }));
  for (const row of rows) written(row);
  reportInboxDoneRowsReappeared([], [rows[0]!, rows[1]!], "list_read");
  assert.equal(reappeared().length, 1, "the oldest was dropped");
});

test("a server switch forgets this tab's written Dones", () => {
  resetInbox([]);
  const row = makeChannelItem();
  written(row);
  reportInboxDoneRowsReappeared([], [row], "list_read");
  assert.equal(reappeared().length, 1, "remembered before the switch");
  emitted = [];
  written(row);
  triggerServerReset();
  reportInboxDoneRowsReappeared([], [row], "list_read");
  assert.deepEqual(reappeared(), []);
});

test("a hold a list answer lifts while the write is in flight is reported once, not again on a later relist", async () => {
  const row = makeChannelItem({ unreadCount: 1 });
  const newer = makeChannelItem({ latestActivitySeq: "102", unreadCount: 2 });
  serveItems([newer]);
  resetInbox([row]);
  api.post = (async () => {
    await useInboxStore.getState().refreshInbox(); // lands before the write answers
    return { data: { ok: true } };
  }) as typeof api.post;
  await useInboxStore.getState().markDone(row, { accepted: row, clickedAtMs: clock() });
  await flushPromises();
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);

  // A filter switch empties and refills the list.
  useInboxStore.setState({ items: [] });
  useInboxStore.setState({ items: [newer] });
  assert.deepEqual(reappeared().map((attrs) => attrs.cause), ["suppression_marker_newer"]);
});

/** Patched in place by a live message at 101 while its frontiers stay at 100; the re-read brings them up to 101, read by then. */
const patchedUnread = () => ({ ...makeChannelItem({ latestActivitySeq: "101", doneFrontierSeq: "100", unreadCount: 1 }), readStateLatestActivitySeq: "100" }) as ChannelItem;
const caughtUpRead = () => makeChannelItem({ latestActivitySeq: "101", doneFrontierSeq: "101", unreadCount: 0 });

test("a failed frontier catch-up re-Done is done_failed only", async () => {
  const shown = patchedUnread();
  let writes = 0;
  api.post = (async () => {
    writes += 1;
    if (writes > 1) throw new Error("boom");
    return { data: { ok: true } };
  }) as typeof api.post;
  serveItems([caughtUpRead()]);
  resetInbox([shown]);
  await useInboxStore.getState().markDone(shown, { accepted: shown, clickedAtMs: clock() });
  // The catch-up Done runs in a microtask; its failure restores the row through a list read.
  await vi.waitFor(() => assert.deepEqual(visibleKeys(), [getInboxItemKey(shown)]), { timeout: 5_000 });
  await flushPromises();

  assert.equal(writes, 2, "the catch-up Done was sent");
  assert.deepEqual(reappeared().map((attrs) => attrs.cause), ["done_failed"]);
  assert.equal(reappeared()[0]!.was_unread_at_click, true, "the press's unread state, not the re-read row's");
});

test("after a frontier catch-up, a later relist keeps the press's unread state", async () => {
  const shown = patchedUnread();
  serveItems([caughtUpRead()]);
  resetInbox([shown]);
  await useInboxStore.getState().markDone(shown, { accepted: shown, clickedAtMs: clock() });
  await flushPromises();
  await flushPromises();
  assert.deepEqual(visibleKeys(), []);

  advance(INBOX_LOCAL_MUTATION_HOLD_MS + 1_000);
  await useInboxStore.getState().refreshInbox();
  await flushPromises();
  assert.deepEqual(reappeared().map((attrs) => [attrs.cause, attrs.was_unread_at_click]), [["after_commit_sync_reread", true]]);
});

test("an undo from another device followed by a Done from there again is not after_commit_other_device", async () => {
  const row = await doneAndCommitted();
  handleActivityDoneUpdated({ serverId: "server-1", rowKind: "channel", rowId: row.channelId, done: false, position: null });
  await flushPromises();
  handleActivityDoneUpdated({ serverId: "server-1", rowKind: "channel", rowId: row.channelId, done: true, position: "100" });
  advance(INBOX_LOCAL_MUTATION_HOLD_MS + 1_000);
  serveItems([row]);
  await useInboxStore.getState().refreshInbox();
  await flushPromises();

  assert.deepEqual(reappeared().map((attrs) => attrs.cause), ["after_commit_sync_reread"]);
});

/** A row with no read-state marker (a never-read conversation, a thread with no replies): its Done has no marker to hold on. */
const unmarked = (overrides: Partial<ChannelItem> = {}) => ({ ...makeChannelItem({ unreadCount: 1, ...overrides }), readStateLatestActivitySeq: null }) as ChannelItem;
/** The same row from an older server: no doneFrontierSeq either, so no hold at all. */
const unmarkedLegacy = () => { const row = { ...unmarked() } as Record<string, unknown>; delete row.doneFrontierSeq; return row as unknown as ChannelItem; };

/** markDone on an unmarked row: marker_null at the press, the write succeeds, the re-read no longer lists it. */
async function unheldDoneAndCommitted(row = unmarked()) {
  serveItems([]);
  resetInbox([row]);
  await useInboxStore.getState().markDone(row, { accepted: row, clickedAtMs: clock() - 500 });
  await flushPromises();
  assert.deepEqual(visibleKeys(), []);
  assert.deepEqual(reappeared(), [{ cause: "marker_null", row_kind: "channel", was_unread_at_click: true, ms_since_click: reappeared()[0]?.ms_since_click, seq_changed: "none" }], "marker_null as before, no held attribute");
  emitted = [];
  return row;
}

async function relist(rows: InboxItem[]) {
  serveItems(rows);
  await useInboxStore.getState().refreshInbox();
  await flushPromises();
}

// #triage:#694: no marker, so the Done holds on the row's exact doneFrontierSeq.
test("a no-marker Done relisted with the same doneFrontierSeq stays hidden, then shows after the cap (held=true, hold=frontier)", async () => {
  const row = await unheldDoneAndCommitted();
  await relist([row]); // the lagging view still lists it, nothing new
  assert.deepEqual(visibleKeys(), [], "held: same frontier");
  advance(INBOX_DONE_FRONTIER_HOLD_MS / 2); // the clock also runs: leave room for the reads themselves
  await relist([row]);
  assert.deepEqual(visibleKeys(), [], "still held inside the cap");
  assert.deepEqual(reappeared(), []);

  advance(INBOX_DONE_FRONTIER_HOLD_MS / 2 + 1);
  await relist([row]);
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)], "past the cap the list shows what the server sent");
  assert.deepEqual(reappeared().map((attrs) => [attrs.cause, attrs.held, attrs.hold, attrs.seq_changed, attrs.was_unread_at_click]), [["after_commit_sync_reread", true, "frontier", "none", true]]);

  await relist([row]);
  assert.equal(reappeared().length, 1, "once per Done");
});

test("a no-marker Done relisted with a different doneFrontierSeq shows at once, and the hold is gone", async () => {
  const row = await unheldDoneAndCommitted();
  const replied = unmarked({ latestActivitySeq: "102", lastMessageId: "message-102" });
  await relist([replied]);
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);
  assert.deepEqual(reappeared().map((attrs) => [attrs.cause, attrs.held, attrs.hold]), [["after_commit_new_message", true, "frontier"]]);

  // A later lagging answer with the old frontier does not hide it again.
  await relist([row]);
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);
});

test("the frontier hold compares for equality, never order: a LOWER doneFrontierSeq shows at once", async () => {
  // A thread's first reply has a seq in the thread's own domain, which can be below the parent's seq Done covered.
  const row = await unheldDoneAndCommitted(unmarked({ latestActivitySeq: "500" }));
  await relist([unmarked({ latestActivitySeq: "7", lastMessageId: "reply-1" })]);
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);
});

test("the frontier hold's cap runs from the write, not the press", async () => {
  const row = unmarked();
  api.post = (async () => { advance(8_000); return { data: { ok: true } }; }) as typeof api.post; // the write lands 8 s after markDone
  serveItems([]);
  resetInbox([row]);
  await useInboxStore.getState().markDone(row, { accepted: row, clickedAtMs: clock() });
  await flushPromises();
  advance(INBOX_DONE_FRONTIER_HOLD_MS / 2); // 13 s from markDone, 5 s from the write
  await relist([row]);
  assert.deepEqual(visibleKeys(), [], "held: within the cap from the write");
  advance(INBOX_DONE_FRONTIER_HOLD_MS / 2 + 1);
  await relist([row]);
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);
});

// #triage:#767: one tab Done-ing 189 rows in 2.5 min; RisingWave lagged 21-30 s behind the writes.
test("a no-marker Done stays hidden while a burst's read model lags 25 s after the write; its cap is the marker hold's", async () => {
  assert.equal(INBOX_DONE_FRONTIER_HOLD_MS, INBOX_LOCAL_MUTATION_HOLD_MS);
  const row = await unheldDoneAndCommitted();
  advance(25_000); // nothing new: the same frontier and latest message
  await relist([row]);
  assert.deepEqual(visibleKeys(), [], "held");
  assert.deepEqual(reappeared(), []);
});

const liveMessage = (channelId: string, overrides: Record<string, unknown> = {}) => ({
  id: "message-live", channelId, seq: 101, content: "hi", senderType: "user", senderId: "user-2", senderName: "alice", createdAt: "2026-07-30T00:00:01.000Z", ...overrides,
}) as never;

test("a live message on the conversation ends the frontier hold", async () => {
  const row = await unheldDoneAndCommitted();
  useInboxStore.getState().receiveChannelMessage(liveMessage(row.channelId));
  await relist([row]); // a lagging answer without the message yet
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)], "shown: the hold yields to the new message");
});

/** A followed thread with no replies: no read-state marker, its frontier and latest message are the parent's (seq 500 in the channel). */
function noReplyThread(overrides: Record<string, unknown> = {}): InboxItem {
  return {
    kind: "thread",
    threadChannelId: "thread-694",
    parentMessageId: "parent-694",
    parentChannelId: "channel-5690",
    parentChannelName: "general",
    parentChannelType: "channel",
    parentMessagePreview: "hi",
    parentMessageSenderType: "user",
    parentMessageSenderId: "user-2",
    latestActivityPreview: "hi",
    latestActivitySenderType: "user",
    latestActivitySenderId: "user-2",
    latestActivityMessageId: "parent-694",
    latestActivitySeq: "500",
    doneFrontierSeq: "500",
    readStateLatestActivitySeq: null,
    firstUnreadMessageId: null,
    firstMentionMessageId: null,
    lastActivityAt: "2026-07-30T00:00:00.000Z",
    replyCount: 0,
    lastReplyAt: null,
    unreadCount: 0,
    hasMention: false,
    isFollowing: true,
    taskNumber: null,
    taskStatus: null,
    taskClaimedByName: null,
    ...overrides,
  } as unknown as InboxItem;
}

async function threadDoneAndCommitted(row = noReplyThread()) {
  serveItems([]);
  resetInbox([row]);
  await useInboxStore.getState().markDone(row, { accepted: row, clickedAtMs: clock() });
  await flushPromises();
  assert.deepEqual(visibleKeys(), []);
  assert.deepEqual(reappeared().map((attrs) => [attrs.cause, attrs.row_kind]), [["marker_null", "thread"]]);
  emitted = [];
  return row;
}

test("a thread with no replies: held on the parent's seq; its first reply (a lower seq in the thread's own domain) shows at once", async () => {
  const row = await threadDoneAndCommitted();
  await relist([row]);
  assert.deepEqual(visibleKeys(), [], "held: the same parent frontier");
  await relist([noReplyThread({ doneFrontierSeq: "1", latestActivitySeq: "1", latestActivityMessageId: "reply-1", replyCount: 1 })]);
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);
  // The reply's seq is in another domain than the parent's, so the trace's order compare cannot call it newer: seq_changed=frontier tells it from lag (none).
  assert.deepEqual(reappeared().map((attrs) => [attrs.cause, attrs.held, attrs.hold, attrs.row_kind, attrs.seq_changed]), [["after_commit_sync_reread", true, "frontier", "thread", "frontier"]]);
});

test("a thread's first reply whose seq equals the parent's by chance still shows: its latest message differs", async () => {
  const row = await threadDoneAndCommitted();
  await relist([noReplyThread({ latestActivitySeq: "500", latestActivityMessageId: "reply-1", replyCount: 1 })]);
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);
});

test("a live reply on the thread ends its frontier hold; a quiet line does not", async () => {
  const row = await threadDoneAndCommitted();
  useMessageStore.setState({ currentUserId: "user-me" });
  // A line quiet for people ("converted to a task") leaves a Done row as it is.
  useInboxStore.getState().receiveThreadReply(liveMessage("thread-694", { senderType: "system", senderId: null, quietForPeople: true, conversationContext: { channelType: "thread", parentChannelId: "channel-5690" } }));
  await relist([row]);
  assert.deepEqual(visibleKeys(), [], "a quiet line keeps the hold");

  useInboxStore.getState().receiveThreadReply(liveMessage("thread-694", { conversationContext: { channelType: "thread", parentChannelId: "channel-5690" } }));
  await relist([row]); // a lagging answer without the reply yet
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)], "a person's reply shows it");
  useMessageStore.setState({ currentUserId: null });
});

test("a no-marker Done whose write failed drops its frontier hold (done_failed)", async () => {
  const row = unmarked();
  api.post = (async () => { throw new Error("boom"); }) as typeof api.post;
  serveItems([row]);
  resetInbox([row]);
  await useInboxStore.getState().markDone(row, { accepted: row, clickedAtMs: clock() });
  await flushPromises();
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);
  assert.deepEqual(reappeared().map((attrs) => attrs.cause), ["marker_null", "done_failed"]);
});

test("a Done with neither marker nor frontier (an older server) arms no hold: relisted at once, held=false", async () => {
  const row = await unheldDoneAndCommitted(unmarkedLegacy());
  await relist([row]);
  assert.deepEqual(visibleKeys(), [getInboxItemKey(row)]);
  assert.deepEqual(reappeared().map((attrs) => [attrs.cause, attrs.held, attrs.hold]), [["after_commit_sync_reread", false, undefined]]);
});

test("a marker-held Done is unchanged: the same answer stays hidden, then shows past its 90 s, hold=marker", async () => {
  const row = await doneAndCommitted();
  advance(INBOX_LOCAL_MUTATION_HOLD_MS / 2);
  await relist([row]);
  assert.deepEqual(visibleKeys(), [], "the marker hold runs to its own 90 s");
  advance(INBOX_LOCAL_MUTATION_HOLD_MS);
  await relist([row]);
  assert.deepEqual(reappeared().map((attrs) => [attrs.cause, attrs.held, attrs.hold]), [["after_commit_sync_reread", true, "marker"]]);
});

test("a no-marker Done stays remembered across a list answer that lands while its write is in flight", async () => {
  const row = unmarked();
  let resolvePost!: (value: { data: { ok: true } }) => void;
  api.post = (() => new Promise((resolve) => { resolvePost = resolve; })) as typeof api.post;
  serveItems([]);
  resetInbox([row]);
  const pending = useInboxStore.getState().markDone(row, { accepted: row, clickedAtMs: clock() - 500 });
  await flushPromises();
  assert.equal(INBOX_DONE_FRONTIER_WRITE_HOLD_MS, INBOX_LOCAL_MUTATION_HOLD_MS, "an in-flight write's frontier hold has the marker hold's bound");
  advance(INBOX_LOCAL_MUTATION_HOLD_MS + 1_000); // past every hold, so this answer runs the lapse clear
  await relist([]);
  resolvePost({ data: { ok: true } });
  await pending;
  await flushPromises();
  emitted = [];

  await relist([row]);
  assert.deepEqual(reappeared().map((attrs) => [attrs.cause, attrs.held]), [["after_commit_sync_reread", false]], "its hold lapsed before the write, so none is remembered");
});

test("a no-marker Done arms nothing the marker-hold logic reads: no frontier catch-up re-Done, no suppression_marker_newer", async () => {
  resetInbox([]);
  const shown = patchedUnread();
  const calls: unknown[] = [];
  const markDone = (item: InboxItem) => { calls.push(item); };

  noteInboxDoneRow(getInboxItemKey(shown), shown, shown, clock(), "frontier");
  emitted = [];
  assert.equal(inboxDoneMarkerOnlyCaughtUp(getInboxItemKey(shown), caughtUpRead(), markDone), false);
  await flushPromises();
  assert.deepEqual(calls, [], "no catch-up re-Done");
  assert.deepEqual(reappeared(), [], "no suppression_marker_newer");

  // The same row marker-held: the catch-up applies (so the case above is not vacuous).
  noteInboxDoneRow(getInboxItemKey(shown), shown, shown, clock(), "marker");
  assert.equal(inboxDoneMarkerOnlyCaughtUp(getInboxItemKey(shown), caughtUpRead(), markDone), true);
  await flushPromises();
  assert.equal(calls.length, 1);

  // And once written, the no-marker rows are traced with the hold they got.
  const other = unmarked({ channelId: "channel-unheld" });
  noteInboxDoneRow(getInboxItemKey(other), other, other, clock(), "frontier");
  noteInboxDoneCommitted(getInboxItemKey(other), other, true);
  const legacy = unmarked({ channelId: "channel-legacy" });
  noteInboxDoneRow(getInboxItemKey(legacy), legacy, legacy, clock(), null);
  noteInboxDoneCommitted(getInboxItemKey(legacy), legacy);
  emitted = [];
  reportInboxDoneRowsReappeared([], [other, legacy], "list_read");
  assert.deepEqual(reappeared().map((attrs) => [attrs.cause, attrs.held, attrs.hold]), [["after_commit_sync_reread", true, "frontier"], ["after_commit_sync_reread", false, undefined]]);
});

// #triage:#767: one tab Done-ing 189 rows in 2.5 min; writes took longer than the frontier cap.
test("a no-marker Done keeps its own hold when a later Done's refresh lists it while its slow write is in flight (held=true)", async () => {
  const first = unmarked({ channelId: "channel-first" });
  const second = unmarked({ channelId: "channel-second" });
  let resolveFirst!: (value: { data: { ok: true } }) => void;
  api.post = (() => new Promise((resolve) => { resolveFirst = resolve; })) as typeof api.post;
  serveItems([]);
  resetInbox([first, second]);
  const firstDone = useInboxStore.getState().markDone(first, { accepted: first, clickedAtMs: clock() });
  await flushPromises();

  // 12 s on, the first write has not landed; the next Done's write does, and its refresh still lists the first row.
  advance(12_000);
  api.post = (async () => ({ data: { ok: true } })) as typeof api.post;
  serveItems([first]);
  await useInboxStore.getState().markDone(second, { accepted: second, clickedAtMs: clock() });
  await flushPromises();
  assert.deepEqual(visibleKeys(), [], "the first row stays out while its write is in flight");

  serveItems([]); // the write's own refresh no longer lists it
  resolveFirst({ data: { ok: true } });
  await firstDone;
  await flushPromises();
  emitted = [];
  advance(INBOX_LOCAL_MUTATION_HOLD_MS + 1_000); // past every hold: the server still lists it
  await relist([first]);
  assert.deepEqual(visibleKeys(), [getInboxItemKey(first)]);
  assert.deepEqual(reappeared().map((attrs) => [attrs.cause, attrs.held, attrs.hold]), [["after_commit_sync_reread", true, "frontier"]], "its hold was still armed at the write");
});
