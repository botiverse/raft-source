/**
 * #raft-architecture:#67 (AndyLok 1148112b): replay of the two joint-row
 * "reversals" left after #18851. A background re-read leaves the joint row
 * read; a live message then arrives in that conversation. socketBridge's
 * message:new takes it into the message store first (addMessage re-counts the
 * conversation: the row turns unread, `local_projection`), then patches the
 * row (receiveChannelMessage), then touches the channel (`activity:touch`).
 * A joint row's seqs are the global messages.seq like any row's (Tenny
 * 6943c809), so its cause is judged by seq exactly as a plain row's: the
 * re-count counted past the row's latestActivitySeq, `newer_activity`. What
 * differs on a joint row is its served display pair, which can point at a
 * different message than the storage-latest one (quiet lines, pre-mute, a
 * zero-reply parent).
 * This is one plausible path, not a confirmed match for the production samples
 * (there the touch came 1 ms after the initial patch, well before the
 * projection: AndyLok 52ce431e).
 * The flip says `joint` and, on slock.state.transition (`activity:unread_flip`),
 * its row, so these can be told apart and joined to the row's other events; a
 * clear a server answer made carries the row as that answer served it.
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
const { useChannelStore } = await import("../src/store/channelStore");
const { useServerStore } = await import("../src/store/serverStore");
const { __setActivityUnreadEmitterForTest } = await import("../src/utils/activityUnreadTrace");
const { __setStateTransitionEmitterForTest } = await import("../src/utils/stateTransitionTrace");
const { resetInboxUnreadFlipTraceForTests } = await import("../src/store/inboxUnreadFlipTrace");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { consumeReadStateUpdate } = await import("../src/store/readStateSync");
const { default: api } = await import("../src/api/client");

const originalGet = api.get.bind(api);
const SERVER = "server-1";
const CHANNEL = "joint-67";
/** The served row's seq: the global messages.seq of its latest message, message-100. */
const SERVED_SEQ = "100";

type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

function jointRow(overrides: Partial<ChannelItem> = {}): ChannelItem {
  return {
    kind: "channel",
    channelId: CHANNEL,
    channelName: "shared",
    channelType: "joint",
    lastMessageId: "message-100",
    latestActivitySeq: SERVED_SEQ,
    doneFrontierSeq: SERVED_SEQ,
    readStateLatestActivitySeq: null,
    firstUnreadMessageId: null,
    firstMentionMessageId: null,
    lastMessageAt: "2026-12-13T02:36:00.000Z",
    lastMessagePreview: "hello",
    lastMessageSenderType: "user",
    lastMessageSenderId: "user-2",
    lastMessageSenderName: "alice",
    unreadCount: 0,
    hasMention: false,
    ...overrides,
  } as ChannelItem;
}

const message = (seq: number, createdAt = "2026-12-13T02:36:00.000Z") => ({
  id: `message-${seq}`, channelId: CHANNEL, seq, senderId: "user-2", senderType: "user", senderName: "alice",
  content: "hi", createdAt, messageType: "text",
});

let emitted: Array<Record<string, unknown>> = [];
let transitions: Array<{ key: { event: string; entityId: string }; meta: { outcomeDetail: string } }> = [];
const flips = () => emitted.map((event) => [event.direction, event.source, event.cause]);
const rowFlips = () => transitions.filter((t) => t.key.event === "activity:unread_flip").map((t) => [t.key.entityId, t.meta.outcomeDetail]);
const listed = () => useInboxStore.getState().items[0] as ChannelItem;

beforeEach(() => {
  emitted = [];
  transitions = [];
  resetInboxUnreadFlipTraceForTests();
  __setActivityUnreadEmitterForTest((_name, attrs) => emitted.push(attrs));
  __setStateTransitionEmitterForTest(((_name: string, attrs: Record<string, unknown>) => transitions.push(attrs as never)) as never);
});
afterEach(() => {
  __setActivityUnreadEmitterForTest(null);
  __setStateTransitionEmitterForTest(null);
  api.get = originalGet;
});

async function readThenLive(live: ReturnType<typeof message>) {
  triggerServerReset();
  useServerStore.setState({ current: { id: SERVER } as never, serverEpoch: 1 } as never);
  const shown = jointRow({ unreadCount: 1, firstUnreadMessageId: "message-100" });
  useInboxStore.setState({
    items: [shown], groups: [], filter: "all", channelFilterId: null, loading: false, loadingMore: false,
    hasMore: false, loaded: true, totalCount: 1, totalUnreadCount: 1, activeUnreadCount: 1, scrollTop: 0, focusedItemKey: null,
  });
  // Read through 100 (its read-state echo came); 98..100 loaded in this tab.
  consumeReadStateUpdate({ serverId: SERVER, scopeId: CHANNEL, maxReadSeq: 100, readStateVersion: 2 });
  useMessageStore.setState({ currentUserId: "user-1", channelMessages: { [CHANNEL]: [message(98), message(99), message(100)] } as never } as never);

  // 1. A background re-read answers the row read.
  api.get = (async () => ({
    headers: { "x-raft-inbox-backend": "postgres" },
    data: {
      // materializedLastReadSeq: not in today's list answer; carried when an answer has it (Tenny 5ddcd14f).
      items: [{ ...jointRow(), materializedLastReadSeq: "99", readState: { kind: "present", readStateVersion: 2, maxReadSeq: "100", latestActivity: null } }],
      totalCount: 1, totalUnreadCount: 0, hasMore: false,
    },
  })) as typeof api.get;
  await useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "visibility" });
  assert.equal(listed().unreadCount, 0);
  assert.deepEqual(flips(), [["to_read", "background_reread", "none"]]);
  assert.equal(emitted[0]!.joint, true);
  // A clear says the answered row as served (Tenny 23926322, 2cd8063c, 5ddcd14f): its unread, seq, last message id, read cursor, the count's cursor and backend.
  assert.deepEqual(rowFlips(), [[`channel:${CHANNEL}`, "direction=to_read;source=background_reread;cause=none;joint=1;row_kind=channel;seq_changed=none;lowered_by_projection_covered_seq=-;answered_unread_count=0;answered_seq=100;answered_last_message_id=message-100;answered_max_read_seq=100;answered_read_state_version=2;answered_materialized_read_seq=99;answered_backend=postgres"]]);
  emitted = [];
  transitions = [];

  // 2. message:new for a new message (socketBridge order): message store first, then the row, then the channel touch.
  useMessageStore.getState().addMessage(live as never, "channel-room");
  assert.equal(listed().unreadCount, 1, "the re-count counted the new message");
  assert.equal(listed().latestActivitySeq, SERVED_SEQ, "the row has not moved yet: its patch comes after");
  // The row's patch (socketBridge passes its live unread; left out here) cannot flip it again: it is already unread.
  useInboxStore.getState().receiveChannelMessage(live as never, undefined as never);
  useChannelStore.getState().touchChannelActivity(CHANNEL, live.createdAt);
}

test("joint row: re-read clears it, then a live message's re-count turns it unread with cause newer_activity (by seq)", async () => {
  await readThenLive(message(101, "2026-12-13T02:36:02.000Z"));
  // countedThroughSeq 101 is past the joint row's latestActivitySeq 100: one seq space, as a plain row.
  assert.deepEqual(flips(), [["to_unread", "local_projection", "newer_activity"]]);
  assert.equal(emitted[0]!.joint, true);
  assert.deepEqual(rowFlips(), [[`channel:${CHANNEL}`, "direction=to_unread;source=local_projection;cause=newer_activity;joint=1;row_kind=channel;seq_changed=none"]]);
  // Its channel's activity:touch carries the same conversation.
  assert.ok(transitions.some((t) => t.key.event === "activity:touch" && t.key.entityId === CHANNEL));
});

test("a joint row's cause is judged by seq exactly as a plain row's", async () => {
  const { reportInboxUnreadFlips, noteActivityRowOpened } = await import("../src/store/inboxUnreadFlipTrace");
  const causes = (base: ChannelItem) => {
    emitted = [];
    const read = { ...base, latestActivitySeq: "100" };
    const unread = (seq: string) => ({ ...read, unreadCount: 1, latestActivitySeq: seq });
    // Counted past the row; counted not past; the row's own seq moved; opened here and unread again at its seq.
    reportInboxUnreadFlips([read], [unread("100")], "local_projection", "101");
    reportInboxUnreadFlips([read], [unread("100")], "local_projection", "100");
    reportInboxUnreadFlips([read], [unread("101")], "in_place_patch");
    noteActivityRowOpened({ ...read, unreadCount: 1 });
    reportInboxUnreadFlips([read], [unread("100")], "background_reread");
    return emitted.map((event) => [event.cause, event.joint]);
  };
  assert.deepEqual(causes(jointRow()), [["newer_activity", true], ["none", true], ["newer_activity", true], ["open_read_reverted", true]]);
  assert.deepEqual(causes(jointRow({ channelId: "plain-67", channelType: "channel" })), [["newer_activity", false], ["none", false], ["newer_activity", false], ["open_read_reverted", false]]);
});

test("a flip on a row that is not joint says joint false", () => {
  triggerServerReset();
  useServerStore.setState({ current: { id: SERVER } as never, serverEpoch: 1 } as never);
  const row = jointRow({ channelId: "plain-67", channelType: "channel", unreadCount: 1 });
  useInboxStore.setState({ items: [row], loaded: true, filter: "all" });
  emitted = [];
  transitions = [];
  useInboxStore.getState().clearReadForChannel("plain-67");
  assert.deepEqual(emitted.map((event) => [event.direction, event.source, event.joint]), [["to_read", "local_read", false]]);
  assert.deepEqual(rowFlips().map(([entityId]) => entityId), ["channel:plain-67"]);
  assert.match(rowFlips()[0]![1]!, /;joint=0;/);
  // A clear no server answer made carries no answered row.
  assert.doesNotMatch(rowFlips()[0]![1]!, /answered_/);
});

test("a clear by a list answer carries the row as served, not as this tab's hold shows it", async () => {
  const { rememberJointOpenReads } = await import("../src/store/inboxJointLiveKeep");
  const { currentTimeMs } = await import("@botiverse/raft-shared");
  triggerServerReset();
  useServerStore.setState({ current: { id: SERVER } as never, serverEpoch: 1 } as never);
  const shown = jointRow({ unreadCount: 1, firstUnreadMessageId: "message-100" });
  useInboxStore.setState({
    items: [shown], groups: [], filter: "all", channelFilterId: null, loading: false, loadingMore: false,
    hasMore: false, loaded: true, totalCount: 1, totalUnreadCount: 1, activeUnreadCount: 1, scrollTop: 0, focusedItemKey: null,
  });
  // Read here at message-100 (the hold only; the store row left unread so the answer makes the clear).
  rememberJointOpenReads([shown], CHANNEL, 90_000, currentTimeMs());
  api.get = (async () => ({
    data: { items: [{ ...jointRow({ unreadCount: 2 }), readState: { kind: "absent" } }], totalCount: 1, totalUnreadCount: 2, hasMore: false },
  })) as typeof api.get;
  await useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "visibility" });
  assert.equal(listed().unreadCount, 0, "the hold shows it read");
  assert.match(rowFlips()[0]![1]!, /^direction=to_read;source=background_reread;.*;answered_unread_count=2;answered_seq=100;answered_last_message_id=message-100;answered_max_read_seq=-;answered_read_state_version=-;answered_materialized_read_seq=-;answered_backend=-$/);
});
