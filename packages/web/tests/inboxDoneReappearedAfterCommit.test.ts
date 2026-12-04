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
const { MAX_COMMITTED_DONES, noteInboxDoneCommitted, noteInboxDoneRow, reportInboxDoneRowsReappeared } = await import("../src/store/inboxDoneRows");

/** markDone's two notes for a held Done whose write succeeded. */
function written(row: ChannelItem) {
  noteInboxDoneRow(getInboxItemKey(row), row, row, Date.now(), true);
  noteInboxDoneCommitted(getInboxItemKey(row), row);
}
const { handleActivityDoneUpdated } = await import("../src/store/inboxDoneEvent");
const { withInboxUnreadSource } = await import("../src/store/inboxUnreadFlipTrace");
const { __setActivityDoneEmitterForTest } = await import("../src/utils/activityDoneTrace");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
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
