/**
 * A reply in a task's own conversation is one unread on its followed row
 * (the task tab's count, the Tasks list's pixel), not two (#proj-workspace:#479:
 * a task tab showed 3 where the server said 2).
 *
 * A task conversation has no `thread:updated`: its `message:new` is what counts
 * (taskConversationReply.ts, called by socketBridge). When the conversation was read
 * in this tab, storing the reply (addMessage) projects the accepted read state
 * over the loaded messages and sets the row's count, this reply included
 * (threadStore's applyReadStateProjection). The task path then added one more
 * on top, so from the first reply on the row was one above the server's.
 * It now asks loadedProjectionCountsMessage, as the Lounge path does.
 */
import assert from "node:assert/strict";
import type { Message } from "../src/store/messageStore";
import type { FollowedThread } from "../src/store/threadStore";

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
const TASK = "task-1";
const CONVERSATION = "task-conv-1";
const CHANNEL = "channel-1";

beforeEach(() => {
  storage.clear();
  resetReadStateSyncForTests();
  api.post = (async () => ({ data: {} })) as typeof api.post;
  api.get = (async () => ({ data: { threads: [] }, headers: {} })) as typeof api.get;
  useServerStore.setState({
    current: { id: SERVER, name: "S", slug: "s", ownerId: "owner-1", onboardingAgentId: null, hideHumansFromMembers: false, plan: "free", planDowngradedAt: null, role: "member", createdAt: "2026-07-12T00:00:00.000Z" },
    serverEpoch: 1,
  } as never);
  useChannelStore.setState({
    channels: [{ id: CHANNEL, serverId: SERVER, name: "general", description: null, type: "channel", createdAt: "2026-07-01T00:00:00.000Z", joined: true }],
    dmChannels: [], loungeChannels: [], dmlessLounges: [], loading: false, dmsLoading: false,
  });
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useMessageStore.setState({ currentUserId: VIEWER });
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  // The task's conversation is followed and read: its row is in the list, at 0.
  useThreadStore.setState({ followedThreads: [followed()] });
});

afterEach(() => {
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
    threadChannelId: CONVERSATION, parentMessageId: "", parentChannelId: CHANNEL, parentChannelName: "general",
    parentChannelType: "channel", parentMessagePreview: "", parentMessageSenderType: "user",
    parentMessageSenderId: "user-2", replyCount: 1, lastReplyAt: "2026-07-12T00:00:00.000Z", unreadCount: 0,
    conversationKind: "task", taskId: TASK, taskNumber: 10, taskStatus: "in_progress", taskClaimedByName: null,
    ...overrides,
  } as FollowedThread;
}

/** Message number `seq` of the task's conversation, by someone else unless said, as the server sends it. */
function reply(seq: number, overrides: Partial<Message> = {}): Message {
  return {
    id: `reply-${seq}`, seq, channelId: CONVERSATION, senderType: "user", senderId: "user-2", senderName: "Lin",
    content: `reply ${seq}`, createdAt: `2026-07-12T00:0${seq}:00.000Z`,
    conversationContext: { channelType: "task", taskId: TASK, parentChannelId: CHANNEL, parentChannelType: "channel" },
    ...overrides,
  } as Message;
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

const messageNew = (message: Message) => socketHandler("message:new")(message);

/** The conversation was shown and read in this tab: its first message is loaded and the read through it is accepted. */
function readConversationHere() {
  useMessageStore.setState({ channelMessages: { [CONVERSATION]: [reply(1)] } });
  socketHandler("read_state:updated")({ serverId: SERVER, scopeId: CONVERSATION, maxReadSeq: 1, readStateVersion: 1 });
}

const row = () => useThreadStore.getState().followedThreads.find((thread) => thread.threadChannelId === CONVERSATION);

test("a task conversation read here: each reply is one more unread, not two", () => {
  readConversationHere();
  messageNew(reply(2));
  assert.equal(row()?.unreadCount, 1, "the first reply");
  assert.equal(row()?.firstUnreadMessageId, "reply-2");
  messageNew(reply(3));
  assert.equal(row()?.unreadCount, 2, "the second reply: what the server counts (it showed 3)");
  messageNew(reply(4));
  assert.equal(row()?.unreadCount, 3);
  assert.equal(row()?.replyCount, 4, "the reply count still moves by one per reply");
});

test("a task conversation not loaded here still counts from message:new alone, one per reply", () => {
  messageNew(reply(2));
  assert.equal(row()?.unreadCount, 1);
  assert.equal(row()?.firstUnreadMessageId, "reply-2");
  messageNew(reply(3));
  assert.equal(row()?.unreadCount, 2);
});

test("the person's own reply raises nothing, loaded or not", () => {
  readConversationHere();
  messageNew(reply(2, { senderId: VIEWER }));
  assert.equal(row()?.unreadCount, 0);
});
