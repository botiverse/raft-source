/**
 * #triage:#682: opening an Activity row reads it, and its read-all answer
 * moves the read ledger unread is counted from right away. Before, the ledger
 * kept the pre-open cursor until the socket echo, so any re-count of the
 * conversation in between (a message load, a live message, a gap sync) turned
 * the opened row unread again (`open_read_reverted`), and a missed echo left
 * it so.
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
const { useMessageStore } = await import("../src/store/messageStore");
const { useServerStore } = await import("../src/store/serverStore");
const { __setActivityUnreadEmitterForTest } = await import("../src/utils/activityUnreadTrace");
const { readActivityRowOnOpen, resetInboxUnreadFlipTraceForTests } = await import("../src/store/inboxUnreadFlipTrace");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { consumeReadStateUpdate, getAcceptedReadState } = await import("../src/store/readStateSync");
const { applyReadStateUpdate } = await import("../src/store/applyReadStateUpdate");
const { resetInFlightReadHoldsForTests } = await import("../src/store/inboxInFlightReadHold");
const { default: api } = await import("../src/api/client");

const originalPost = api.post.bind(api);
const originalGet = api.get.bind(api);
const SERVER = "server-1";
const CHANNEL = "channel-682";

type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

function row(overrides: Partial<ChannelItem> = {}): ChannelItem {
  return {
    kind: "channel",
    channelId: CHANNEL,
    channelName: "general",
    channelType: "channel",
    lastMessageId: "message-100",
    latestActivitySeq: "100",
    doneFrontierSeq: "100",
    readStateLatestActivitySeq: "100",
    firstUnreadMessageId: "message-99",
    firstMentionMessageId: null,
    lastMessageAt: "2026-11-28T00:00:00.000Z",
    lastMessagePreview: "hello",
    lastMessageSenderType: "user",
    lastMessageSenderId: "user-2",
    lastMessageSenderName: "alice",
    unreadCount: 2,
    hasMention: false,
    ...overrides,
  } as ChannelItem;
}

const message = (seq: number) => ({
  id: `message-${seq}`, channelId: CHANNEL, seq, senderId: "user-2", senderType: "user", senderName: "alice",
  content: "hi", createdAt: "2026-11-28T00:00:00.000Z", messageType: "text",
});

let emitted: Array<Record<string, unknown>> = [];

/** A listed unread row, read through 98 in the ledger, with 98..100 loaded here. */
function setup(item = row()) {
  triggerServerReset();
  useServerStore.setState({ current: { id: SERVER } as never, serverEpoch: 1 } as never);
  useInboxStore.setState({
    items: [item], groups: [], filter: "all", channelFilterId: null, loading: false, loadingMore: false,
    hasMore: false, loaded: true, totalCount: 1, totalUnreadCount: item.unreadCount, activeUnreadCount: item.unreadCount,
    scrollTop: 0, focusedItemKey: null,
  });
  consumeReadStateUpdate({ serverId: SERVER, scopeId: CHANNEL, maxReadSeq: 98, readStateVersion: 1 });
  useMessageStore.setState({ currentUserId: "user-1", channelMessages: { [CHANNEL]: [message(98), message(99), message(100)] } as never } as never);
  return item;
}

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Open the row from Activity; its read-all answers read-through-100 at version 2. */
async function openRow(item: ChannelItem, ack: Record<string, unknown> = { ok: true, seq: 100, readStateVersion: 2 }) {
  api.post = (async () => ({ data: ack })) as typeof api.post;
  await readActivityRowOnOpen(item, () => useInboxStore.getState().markRead(item));
  await flush();
}

const listed = () => useInboxStore.getState().items[0] as ChannelItem;
const flips = () => emitted.map((event) => [event.direction, event.source, event.cause]);

beforeEach(() => {
  emitted = [];
  resetInboxUnreadFlipTraceForTests();
  resetInFlightReadHoldsForTests();
  __setActivityUnreadEmitterForTest((_name, attrs) => emitted.push(attrs));
});
afterEach(() => {
  __setActivityUnreadEmitterForTest(null);
  api.post = originalPost;
  api.get = originalGet;
});

test("the read-all answer moves the read ledger: a re-count before the echo keeps the opened row read", async () => {
  const item = setup();
  await openRow(item);
  assert.equal(listed().unreadCount, 0);
  assert.deepEqual(
    { maxReadSeq: getAcceptedReadState(SERVER, CHANNEL)?.maxReadSeq, readStateVersion: getAcceptedReadState(SERVER, CHANNEL)?.readStateVersion },
    { maxReadSeq: 100, readStateVersion: 2 },
  );
  emitted = [];
  // Opening the conversation, a live message or a gap sync re-counts the scope.
  useMessageStore.getState().applyReadStateProjection(CHANNEL);
  assert.equal(listed().unreadCount, 0, "not turned unread by the old cursor");
  assert.deepEqual(flips(), []);
});

test("a missed socket echo no longer leaves the opened row unread", async () => {
  const item = setup();
  await openRow(item);
  // No read_state:updated ever arrives; the tab keeps re-counting.
  useMessageStore.getState().applyReadStateProjection(CHANNEL);
  useMessageStore.getState().applyReadStateProjection(CHANNEL);
  assert.equal(listed().unreadCount, 0);
  assert.equal(useMessageStore.getState().unreadCounts[CHANNEL] ?? 0, 0);
  // The echo when it does come is the same version: nothing changes.
  emitted = [];
  applyReadStateUpdate({ serverId: SERVER, scopeId: CHANNEL, maxReadSeq: 100, readStateVersion: 2 });
  assert.equal(listed().unreadCount, 0);
  assert.deepEqual(flips(), []);
});

test("a genuinely newer message after the open still shows unread", async () => {
  const item = setup();
  await openRow(item);
  emitted = [];
  useMessageStore.setState({ channelMessages: { [CHANNEL]: [message(98), message(99), message(100), message(101)] } as never } as never);
  useMessageStore.getState().applyReadStateProjection(CHANNEL);
  assert.equal(listed().unreadCount, 1, "101 is past the read");
  assert.equal(listed().firstUnreadMessageId, "message-101");
});

test("Mark as Unread from another device after the open still shows unread", async () => {
  const item = setup();
  await openRow(item);
  emitted = [];
  // The other device moves the read back to 98, at a newer version.
  applyReadStateUpdate({ serverId: SERVER, scopeId: CHANNEL, maxReadSeq: 98, readStateVersion: 3 });
  assert.equal(listed().unreadCount, 2);
  assert.deepEqual(flips(), [["to_unread", "realtime_event", "open_read_reverted"]]);
});

test("an answer older than the ledger, or one without a read seq, does not move it", async () => {
  const item = setup();
  consumeReadStateUpdate({ serverId: SERVER, scopeId: CHANNEL, maxReadSeq: 98, readStateVersion: 5 });
  await openRow(item, { ok: true, seq: 100, readStateVersion: 4 });
  assert.equal(getAcceptedReadState(SERVER, CHANNEL)?.readStateVersion, 5);
  assert.equal(getAcceptedReadState(SERVER, CHANNEL)?.maxReadSeq, 98);
  const residue = setup();
  await openRow(residue, { ok: true, readStateVersion: 2, changed: true });
  assert.equal(getAcceptedReadState(SERVER, CHANNEL)?.readStateVersion, 1);
});

test("the chat's own read-all (messageStore.markRead) moves the ledger too", async () => {
  setup();
  api.post = (async () => ({ data: { ok: true, seq: 100, readStateVersion: 2 } })) as typeof api.post;
  await useMessageStore.getState().markRead(CHANNEL);
  await flush();
  assert.equal(getAcceptedReadState(SERVER, CHANNEL)?.maxReadSeq, 100);
  useMessageStore.getState().applyReadStateProjection(CHANNEL);
  assert.equal(useMessageStore.getState().unreadCounts[CHANNEL] ?? 0, 0);
});

test("a thread's read-all through the shared transport moves the ledger too; an agent receiver's does not", async () => {
  setup();
  const { postReadAllCoalesced } = await import("../src/store/transport/inboxTransport");
  api.post = (async () => ({ data: { ok: true, seq: 100, readStateVersion: 2 } })) as typeof api.post;
  await postReadAllCoalesced(CHANNEL, { serverId: SERVER, serverEpoch: 1, principalId: "user-2", receiver: { kind: "agent", id: "agent-1" } });
  await flush();
  assert.equal(getAcceptedReadState(SERVER, CHANNEL)?.maxReadSeq, 98, "an agent's read is not this person's");
  await postReadAllCoalesced(CHANNEL, { serverId: SERVER, serverEpoch: 1, principalId: "user-2" });
  await flush();
  assert.equal(getAcceptedReadState(SERVER, CHANNEL)?.maxReadSeq, 98, "sent as someone else");
  await postReadAllCoalesced(CHANNEL, { serverId: SERVER, serverEpoch: 1, principalId: "user-1" });
  await flush();
  assert.equal(getAcceptedReadState(SERVER, CHANNEL)?.maxReadSeq, 100);
});

test("trace: this tab's re-count is local_projection; a read-state event is realtime_event", async () => {
  const item = setup();
  await openRow(item);
  // Mark as Unread elsewhere, then this tab re-counts after loading a newer message.
  applyReadStateUpdate({ serverId: SERVER, scopeId: CHANNEL, maxReadSeq: 98, readStateVersion: 3 });
  applyReadStateUpdate({ serverId: SERVER, scopeId: CHANNEL, maxReadSeq: 100, readStateVersion: 4 });
  emitted = [];
  useMessageStore.setState({ channelMessages: { [CHANNEL]: [message(98), message(99), message(100), message(101)] } as never } as never);
  useMessageStore.getState().applyReadStateProjection(CHANNEL);
  applyReadStateUpdate({ serverId: SERVER, scopeId: CHANNEL, maxReadSeq: 101, readStateVersion: 5 });
  assert.deepEqual(flips().map(([direction, source]) => [direction, source]), [
    ["to_unread", "local_projection"],
    ["to_read", "realtime_event"],
  ]);
});

test("trace: a live message after the open is newer_activity, though it re-counts before the row's patch", async () => {
  const item = setup();
  await openRow(item);
  emitted = [];
  // socketBridge's message:new: the message store takes it (and re-counts) first, the row's in-place patch after.
  const live = message(101) as never;
  useMessageStore.getState().addMessage(live, "channel-room");
  useInboxStore.getState().receiveChannelMessage(live, undefined as never);
  assert.equal(listed().unreadCount, 1);
  assert.deepEqual(flips(), [["to_unread", "local_projection", "newer_activity"]]);
});

describe("while the read's answer is in flight (local read hold)", () => {
  let settle: (() => Promise<void>) | null = null;
  afterEach(async () => {
    // Each test's read ends, so the next test's open is not taken for the same read in flight.
    await settle?.();
    settle = null;
  });

  /** Open with an answer that has not come yet; returns its resolver. */
  async function openPending(item: ChannelItem) {
    let answer!: (data: Record<string, unknown>) => void;
    let fail!: (error: Error) => void;
    api.get = (async () => ({ data: { items: [], totalCount: 0, totalUnreadCount: 0, hasMore: false } })) as typeof api.get;
    api.post = (() => new Promise((resolve, reject) => {
      answer = (data) => resolve({ data });
      fail = reject;
    })) as typeof api.post;
    const read = readActivityRowOnOpen(item, () => useInboxStore.getState().markRead(item));
    await flush();
    assert.equal(typeof answer, "function", "the read-all was sent");
    assert.equal(listed().unreadCount, 0, "the open read the row");
    settle = async () => { answer({ ok: true, seq: 100, readStateVersion: 2 }); await read; await flush(); };
    return { answer, fail };
  }

  test("a re-count against the old cursor keeps the opened row read", async () => {
    const item = setup();
    const pending = await openPending(item);
    emitted = [];
    useMessageStore.getState().applyReadStateProjection(CHANNEL);
    assert.equal(listed().unreadCount, 0);
    assert.deepEqual(flips(), []);
    pending.answer({ ok: true, seq: 100, readStateVersion: 2 });
    await flush();
    useMessageStore.getState().applyReadStateProjection(CHANNEL);
    assert.equal(listed().unreadCount, 0);
  });

  test("Mark as Unread from another device still shows unread", async () => {
    const item = setup();
    await openPending(item);
    // Its read moves back to 98 at a newer version than this tab held when it read.
    applyReadStateUpdate({ serverId: SERVER, scopeId: CHANNEL, maxReadSeq: 98, readStateVersion: 2 });
    assert.ok(listed().unreadCount > 0);
  });

  test("a genuinely newer message still shows unread", async () => {
    const item = setup();
    await openPending(item);
    useMessageStore.setState({ channelMessages: { [CHANNEL]: [message(98), message(99), message(100), message(101)] } as never } as never);
    useMessageStore.getState().applyReadStateProjection(CHANNEL);
    assert.ok(listed().unreadCount > 0, "101 arrived after the open");
  });

  test("a failed write lifts the hold: the read did not happen", async () => {
    const item = setup();
    const pending = await openPending(item);
    pending.fail(new Error("offline"));
    await flush();
    useInboxStore.setState({ items: [row({ unreadCount: 0, firstUnreadMessageId: null })] });
    useMessageStore.getState().applyReadStateProjection(CHANNEL);
    assert.equal(listed().unreadCount, 2);
  });
});
