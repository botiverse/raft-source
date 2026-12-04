/**
 * The socket seam, `thread:updated` → a followed thread's unread: one reply
 * is one more unread, whichever of its two frames comes first.
 *
 * A reply reaches a follower twice: its own `message:new` (the thread's
 * room) and the parent message's summary, `thread:updated` (the channel's
 * room). A thread read in this tab counts from its loaded replies: storing
 * the reply's `message:new` projects the accepted read state over them and
 * sets the count (messageStore's addMessage, threadStore's
 * applyReadStateProjection). `thread:updated` used to add one more on top of
 * that, so one reply read as 2 in the followed-thread list and in the parent
 * message's summary. A reply the loaded projection has counted is not
 * counted again (loungeThreadReply's replyAlreadyCounted, asked by both
 * paths of socketBridge's threadUpdated).
 */
import assert from "node:assert/strict";
import type { Message } from "../src/store/messageStore";
import type { FollowedThread, ThreadSummary } from "../src/store/threadStore";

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
const { useChannelStore } = await import("../src/store/channelStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { resetReadStateSyncForTests } = await import("../src/store/readStateSync");
const { useServerStore } = await import("../src/store/serverStore");
const { buildMainLayoutSocketBindings, __cancelFollowedThreadsRefreshForTests } = await import("../src/store/socketBridge");
const { useThreadStore } = await import("../src/store/threadStore");

const originalPost = api.post.bind(api);
const originalGet = api.get.bind(api);
const VIEWER = "viewer-1";
const SERVER = "server-1";
const THREAD = "thread-1";
const PARENT = "parent-1";
const CHANNEL = "channel-1";

let requests = 0;

beforeEach(() => {
  storage.clear();
  resetReadStateSyncForTests();
  requests = 0;
  api.post = (async () => { requests += 1; return { data: {} }; }) as typeof api.post;
  api.get = (async () => { requests += 1; return { data: { threads: [] }, headers: {} }; }) as typeof api.get;
  useServerStore.setState({
    current: { id: SERVER, name: "S", slug: "s", ownerId: "owner-1", onboardingAgentId: null, hideHumansFromMembers: false, plan: "free", planDowngradedAt: null, role: "member", createdAt: "2026-07-12T00:00:00.000Z" },
    serverEpoch: 1,
  } as never);
  // An ordinary channel this person is a member of: its room brings `thread:updated`.
  useChannelStore.setState({
    channels: [{ id: CHANNEL, serverId: SERVER, name: "general", description: null, type: "channel", createdAt: "2026-07-01T00:00:00.000Z", joined: true }],
    dmChannels: [], loungeChannels: [], dmlessLounges: [], loading: false, dmsLoading: false,
  });
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useMessageStore.setState({ currentUserId: VIEWER });
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  // The thread is followed and read: its row is in the list, at 0, and the parent message has its summary.
  useThreadStore.setState({ followedThreads: [followed()], summaries: { [PARENT]: summary() } });
});

afterEach(() => {
  // A frame for a thread the list lacks schedules a reload of the list: none may outlive its test.
  __cancelFollowedThreadsRefreshForTests();
  api.post = originalPost;
  api.get = originalGet;
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  resetReadStateSyncForTests();
});

function followed(overrides: Partial<FollowedThread> = {}): FollowedThread {
  return {
    threadChannelId: THREAD, parentMessageId: PARENT, parentChannelId: CHANNEL, parentChannelName: "general",
    parentChannelType: "channel", parentMessagePreview: "parent", parentMessageSenderType: "user",
    parentMessageSenderId: "user-2", replyCount: 1, lastReplyAt: "2026-07-12T00:00:00.000Z", unreadCount: 0,
    taskNumber: null, taskStatus: null, taskClaimedByName: null,
    ...overrides,
  } as FollowedThread;
}

function summary(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    threadChannelId: THREAD, replyCount: 1, lastReplyAt: "2026-07-12T00:00:00.000Z",
    participantIds: ["user-2"], unreadCount: 0, firstUnreadMessageId: null,
    ...overrides,
  };
}

/** Reply number `seq` of the thread, by someone else unless said, as the server sends it. */
function reply(seq: number, overrides: Partial<Message> = {}): Message {
  return {
    id: `reply-${seq}`, seq, channelId: THREAD, senderType: "user", senderId: "user-2", senderName: "Lin",
    content: `reply ${seq}`, createdAt: `2026-07-12T00:0${seq}:00.000Z`,
    conversationContext: { channelType: "thread", parentMessageId: PARENT, parentChannelId: CHANNEL, parentChannelType: "channel" },
    ...overrides,
  };
}

function socketHandler(event: string) {
  const bindings = buildMainLayoutSocketBindings(
    { connected: true, emit() {}, on() {}, off() {}, onAny() {}, offAny() {}, disconnect() {}, connect() {} },
    () => {}, async () => {}, () => {}, () => {},
  );
  const binding = bindings.find((item) => item.event === event);
  assert.ok(binding);
  return binding.handler;
}

/** The reply's own frame, to the thread's room. */
const messageNew = (message: Message) => socketHandler("message:new")(message);

/** The parent message's summary after the reply, to the channel's room. */
function threadUpdated(message: Message) {
  socketHandler("thread:updated")({
    parentMessageId: PARENT, threadChannelId: THREAD, replyCount: message.seq,
    lastReplyAt: message.createdAt, participantIds: [message.senderId], latestReply: message,
  });
}

/** The thread was opened and read in this tab: its first reply is loaded and the read through it is accepted. */
function readThreadHere() {
  useMessageStore.setState({ channelMessages: { [THREAD]: [reply(1)] } });
  socketHandler("read_state:updated")({ serverId: SERVER, scopeId: THREAD, maxReadSeq: 1, readStateVersion: 1 });
}

const followedUnread = () => useThreadStore.getState().followedThreads.find((thread) => thread.threadChannelId === THREAD)?.unreadCount;
const summaryUnread = () => useThreadStore.getState().summaries[PARENT]?.unreadCount;
const counts = () => ({ followed: followedUnread(), summary: summaryUnread() });

test("a thread read here: one reply, message:new then thread:updated, is one unread in the followed list and on the parent message", () => {
  readThreadHere();
  messageNew(reply(2));
  assert.deepEqual(counts(), { followed: 1, summary: 1 }, "counted from the loaded replies");
  threadUpdated(reply(2));
  assert.deepEqual(counts(), { followed: 1, summary: 1 }, "the summary frame adds nothing to it");
  assert.equal(useThreadStore.getState().followedThreads[0]?.firstUnreadMessageId, "reply-2");
});

test("a thread read here: thread:updated before message:new ends at one too", () => {
  readThreadHere();
  threadUpdated(reply(2));
  assert.deepEqual(counts(), { followed: 1, summary: 1 }, "the reply is not loaded yet: this frame counts it");
  messageNew(reply(2));
  assert.deepEqual(counts(), { followed: 1, summary: 1 }, "the projection sets the same count, it does not add");
});

test("a thread read here: a second reply is two, in either order of its frames", () => {
  readThreadHere();
  messageNew(reply(2));
  threadUpdated(reply(2));
  messageNew(reply(3));
  threadUpdated(reply(3));
  assert.deepEqual(counts(), { followed: 2, summary: 2 }, "message:new first, twice");

  threadUpdated(reply(4));
  messageNew(reply(4));
  assert.deepEqual(counts(), { followed: 3, summary: 3 }, "then thread:updated first");
});

test("a thread not loaded in this tab still counts from thread:updated alone, one per reply", () => {
  threadUpdated(reply(2));
  assert.deepEqual(counts(), { followed: 1, summary: 1 });
  threadUpdated(reply(3));
  assert.deepEqual(counts(), { followed: 2, summary: 2 });
});

test("a thread whose replies arrive but which was never read here (no read point to count from) counts once per reply", () => {
  // Followed, so the server puts this connection in its room: message:new arrives, stored, with nothing to project.
  messageNew(reply(2));
  assert.deepEqual(counts(), { followed: 0, summary: 0 }, "message:new alone is not what counts an ordinary thread");
  threadUpdated(reply(2));
  assert.deepEqual(counts(), { followed: 1, summary: 1 });
});

test("the person's own reply raises nothing, by either frame", () => {
  readThreadHere();
  messageNew(reply(2, { senderId: VIEWER }));
  threadUpdated(reply(2, { senderId: VIEWER }));
  assert.deepEqual(counts(), { followed: 0, summary: 0 });
});

test("the thread on screen: thread:updated adds nothing and leaves the parent message read", () => {
  readThreadHere();
  useThreadStore.setState({ openThreadChannelId: THREAD, openParentMessageId: PARENT, openParentChannelId: CHANNEL } as never);
  messageNew(reply(2));
  const afterMessage = followedUnread();
  threadUpdated(reply(2));
  assert.equal(followedUnread(), afterMessage, "nothing added by the summary frame");
  assert.equal(summaryUnread(), 0, "read where it is shown");
});

test("no frame here asks the server for anything: the thread is in the list, nothing is reloaded", () => {
  readThreadHere();
  messageNew(reply(2));
  threadUpdated(reply(2));
  assert.equal(requests, 0);
});
