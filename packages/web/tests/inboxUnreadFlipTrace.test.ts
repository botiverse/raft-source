/**
 * #proj-o11y:#53: an Activity row's unread state flipping without the person
 * acting on it is reported with what changed the list
 * (slock.activity.unread_state_flipped); the person's own marks are not.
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

const { useInboxStore } = await import("../src/store/inboxStore");
const { __setActivityUnreadEmitterForTest } = await import("../src/utils/activityUnreadTrace");
const { MAX_FLIP_EVENTS_PER_CHANGE, readActivityRowOnOpen, resetInboxUnreadFlipTraceForTests, withInboxUnreadSource } = await import("../src/store/inboxUnreadFlipTrace");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { resetInFlightReadHoldsForTests } = await import("../src/store/inboxInFlightReadHold");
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
  // A test's read whose ack has not reached the ledger yet would hold the next test's answers read.
  resetInFlightReadHoldsForTests();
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




let emitted: Array<Record<string, unknown>> = [];
beforeEach(() => {
  emitted = [];
  resetInboxUnreadFlipTraceForTests();
  __setActivityUnreadEmitterForTest((_name, attrs) => emitted.push(attrs));
  api.post = (async () => ({ data: { ok: true } })) as typeof api.post;
});
afterEach(() => {
  __setActivityUnreadEmitterForTest(null);
  restoreApi();
  resetInbox();
});

const unread = (overrides: Partial<ChannelItem> = {}) => makeChannelItem({ unreadCount: 2, firstUnreadMessageId: "message-1", ...overrides });
const read = (overrides: Partial<ChannelItem> = {}) => makeChannelItem({ unreadCount: 0, ...overrides });
const setItems = (items: InboxItem[]) => useInboxStore.setState({ items });

test("opening a row reads it (open_read); the row turning unread again with no newer activity is open_read_reverted", async () => {
  const row = unread();
  resetInbox([row]);
  emitted = [];

  void readActivityRowOnOpen(row, () => useInboxStore.getState().markRead(row));
  assert.equal(useInboxStore.getState().items[0]!.unreadCount, 0, "the open read it");
  assert.deepEqual(emitted.map((event) => [event.direction, event.source, event.cause]), [["to_read", "open_read", "none"]]);

  withInboxUnreadSource("background_reread", () => setItems([unread()]));
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1]!.direction, "to_unread");
  assert.equal(emitted[1]!.source, "background_reread");
  assert.equal(emitted[1]!.cause, "open_read_reverted");
  assert.equal(emitted[1]!.row_kind, "channel");
  assert.equal(emitted[1]!.seq_changed, "none");
  assert.equal(typeof emitted[1]!.ms_since_open, "number");
  assert.equal(emitted[1]!.unread_after, 2);
});

test("a background list load that serves a read row unread is a background_reread flip; a newer message is newer_activity", async () => {
  resetInbox([read()]);
  emitted = [];
  serveItems([unread({ latestActivitySeq: "101", lastMessageId: "message-101" })]);
  await useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "visibility" });

  assert.equal(emitted.length, 1);
  assert.deepEqual([emitted[0]!.direction, emitted[0]!.source, emitted[0]!.cause, emitted[0]!.seq_changed], ["to_unread", "background_reread", "newer_activity", "both"]);
  assert.equal("ms_since_open" in emitted[0]!, false, "never opened here");
});

test("a foreground list load is list_refresh", async () => {
  resetInbox([unread()]);
  emitted = [];
  serveItems([read()]);
  await useInboxStore.getState().loadInbox({ reset: true, reason: "manual" });
  assert.deepEqual(emitted.map((event) => [event.direction, event.source]), [["to_read", "list_refresh"]]);
});

test("the person's own Mark as Unread / Read is not reported", async () => {
  const row = read();
  resetInbox([row]);
  emitted = [];
  void useInboxStore.getState().markUnread(row);
  await flushPromises();
  const marked = useInboxStore.getState().items[0]!;
  void useInboxStore.getState().markRead(marked);
  await flushPromises();
  assert.deepEqual(emitted, []);
});

test("Mark as Unread answered 'marked' (no count): putting the row back to its dot is still the person's act", async () => {
  const row = read();
  resetInbox([row]);
  emitted = [];
  api.post = (async () => ({ data: { unreadCount: 0, markedUnread: true, readStateVersion: 2, maxReadSeq: "100" } })) as typeof api.post;
  await useInboxStore.getState().markUnread(row);
  await flushPromises();
  assert.deepEqual(emitted, []);
});

test("a tag covers only the changes made inside it; nested tags restore the outer one; untagged is unknown", () => {
  resetInbox([read()]);
  emitted = [];
  withInboxUnreadSource("list_refresh", () => {
    setItems([unread()]);
    withInboxUnreadSource("realtime_event", () => setItems([read()]));
    setItems([unread()]);
  });
  setItems([read()]);
  assert.deepEqual(emitted.map((event) => event.source), ["list_refresh", "realtime_event", "list_refresh", "unknown"]);
});

test("inside the person's own act, an action's own tag does not take over", () => {
  const row = unread();
  resetInbox([row]);
  emitted = [];
  withInboxUnreadSource("user_action", () => useInboxStore.getState().clearReadForChannel(row.channelId));
  assert.deepEqual(emitted, []);
});

test("a read in this tab outside the list (the open conversation reading a message) is local_read", () => {
  const row = unread();
  resetInbox([row]);
  emitted = [];
  useInboxStore.getState().clearReadForChannel(row.channelId);
  assert.deepEqual(emitted.map((event) => [event.direction, event.source]), [["to_read", "local_read"]]);
});

test("this tab's own re-count making an opened row unread again, with no newer activity, is local_projection + open_read_reverted (#triage:#682)", () => {
  const row = unread();
  resetInbox([row]);
  void readActivityRowOnOpen(row, () => useInboxStore.getState().markRead(row));
  emitted = [];
  useInboxStore.getState().applyReadStateProjection(row.channelId, {
    unreadCount: 2,
    hasMention: false,
    firstUnreadMessageId: "message-1",
    firstMentionMessageId: null,
    complete: true,
  } as Parameters<ReturnType<typeof useInboxStore.getState>["applyReadStateProjection"]>[1]);
  assert.deepEqual(emitted.map((event) => [event.direction, event.source, event.cause]), [["to_unread", "local_projection", "open_read_reverted"]]);
});

test("one change that flips many rows reports at most MAX_FLIP_EVENTS_PER_CHANGE, each with the total", () => {
  const rows = Array.from({ length: MAX_FLIP_EVENTS_PER_CHANGE + 10 }, (_, index) => read({ channelId: `channel-${index}` }));
  resetInbox(rows);
  emitted = [];
  withInboxUnreadSource("realtime_event", () => setItems(rows.map((row) => ({ ...row, unreadCount: 1 }))));
  assert.equal(emitted.length, MAX_FLIP_EVENTS_PER_CHANGE);
  assert.ok(emitted.every((event) => event.flips_in_change === MAX_FLIP_EVENTS_PER_CHANGE + 10));
});
