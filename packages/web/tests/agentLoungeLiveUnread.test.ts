/**
 * Agent Lounge v0: a Lounge row's unread is the unread of the threads the
 * person follows there, and a follow lists the Lounge. Nobody but its agent
 * is a member of a Lounge, so nobody is in its socket room by membership, and
 * the server sends a reply's `thread:updated` only to that room. What every
 * follower of a thread does get is the reply's own `message:new` (the server
 * puts the followers' sockets in the thread's room). So that frame is the one
 * owner of a Lounge thread's live count: these tests pin that a reply counts
 * once, with or without `thread:updated`, read here before or not, and that a
 * thread the server followed for the person brings its Lounge's row.
 */
import assert from "node:assert/strict";
import { vi } from "vitest";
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
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  },
  configurable: true,
});

const api = (await import("../src/api/client")).default;
const { useMessageStore } = await import("../src/store/messageStore");
const { useServerStore } = await import("../src/store/serverStore");
const { buildMainLayoutSocketBindings, __cancelFollowedThreadsRefreshForTests } = await import("../src/store/socketBridge");
const { useThreadStore } = await import("../src/store/threadStore");
const { resetReadStateSyncForTests } = await import("../src/store/readStateSync");
const { markRwAnswered, resetRwFreshness } = await import("../src/store/rwFreshness");
const { agentLoungeUnreadNow, isAgentLoungeListed } = await import("../src/components/agent/agentLounge");
const { useChannelStore } = await import("../src/store/channelStore");
const { DM_LIST_READ_DELAY_MS, __resetLoungeFollowListingForTests } = await import("../src/store/loungeFollowListing");
const { AGENT_LOUNGE_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
type Channel = import("../src/store/channelStore").Channel;

const originalPost = api.post.bind(api);
const originalGet = api.get.bind(api);
const VIEWER = "viewer-1";
const THREAD = "thread-1";
const PARENT = "parent-1";
const LOUNGE = "lounge-1";
const GENERAL = "channel-1";
const SERVER = "server-1";
/** Longer than either debounce: the followed list's reload and the DM list's read (1.5 s each). */
const AFTER_RELOADS_MS = 2 * DM_LIST_READ_DELAY_MS;

const LOUNGE_ROW: Channel = {
  id: LOUNGE, serverId: SERVER, name: "_lounge-nova-ab12", description: null, type: "channel",
  createdAt: "2026-11-01T00:00:00.000Z", loungeAgentId: "agent-1", joined: false, listed: true,
};
const GENERAL_ROW: Channel = {
  id: GENERAL, serverId: SERVER, name: "general", description: null, type: "channel", createdAt: "2026-11-01T00:00:00.000Z", joined: true,
};

let followedListReads = 0;
let dmListReads = 0;
/** What the server answers from here on: its followed-thread list (unread ones) and its DM list. */
let served: { threads: FollowedThread[]; dmList: unknown } = { threads: [], dmList: { dms: [], lounges: [] } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  storage.clear();
  resetReadStateSyncForTests();
  followedListReads = 0;
  dmListReads = 0;
  served = { threads: [], dmList: { dms: [], lounges: [] } };
  api.post = (async () => ({ data: {} })) as typeof api.post;
  api.get = (async (url: string) => {
    if (url === "/channels/dm") { dmListReads += 1; return { data: served.dmList }; }
    followedListReads += 1;
    return { data: { threads: served.threads }, headers: {} };
  }) as typeof api.get;
  useServerStore.setState({
    current: { id: SERVER, name: "S", slug: "s", ownerId: "owner-1", onboardingAgentId: null, hideHumansFromMembers: false, plan: "free", planDowngradedAt: null, role: "member", createdAt: "2026-07-12T00:00:00.000Z" },
    serverEpoch: 1,
  } as never);
  setServerFeatureFlagForTests(SERVER, AGENT_LOUNGE_FLAG_KEY, true);
  useChannelStore.setState({ channels: [GENERAL_ROW], dmChannels: [], loungeChannels: [LOUNGE_ROW], dmlessLounges: [], dmListAnswer: { seq: 0, namesLounges: true }, loading: false, dmsLoading: false });
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useMessageStore.setState({ currentUserId: VIEWER });
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  // The thread is followed and read: its row is still in the list, at 0.
  useThreadStore.setState({ followedThreads: [followed()], summaries: { [PARENT]: summary() } });
  markRwAnswered("followed");
});

afterEach(() => {
  __cancelFollowedThreadsRefreshForTests();
  __resetLoungeFollowListingForTests();
  vi.useRealTimers();
  api.post = originalPost;
  api.get = originalGet;
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
  resetRwFreshness();
});

function followed(overrides: Partial<FollowedThread> = {}): FollowedThread {
  return {
    threadChannelId: THREAD, parentMessageId: PARENT, parentChannelId: LOUNGE, parentChannelName: "_lounge-nova-ab12",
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

/** Someone else's reply in the thread, as the server sends it: it says where the thread hangs. */
function reply(overrides: Partial<Message> = {}, parentChannelId = LOUNGE): Message {
  return {
    id: "reply-2", seq: 2, channelId: THREAD, senderType: "user", senderId: "user-2", senderName: "Lin",
    content: "hello", createdAt: "2026-07-12T00:01:00.000Z",
    conversationContext: { channelType: "thread", parentMessageId: PARENT, parentChannelId, parentChannelType: "channel" },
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

/** The reply's own frame, sent to the thread's room: every follower of the thread gets it. */
const messageNew = (message: Message) => socketHandler("message:new")(message);

/** The reply's summary, sent to the room of the channel the thread hangs off: for a Lounge, only who has it open gets it. */
function threadUpdated(message: Message, replyCount = 2) {
  socketHandler("thread:updated")({
    parentMessageId: PARENT, threadChannelId: THREAD, replyCount,
    lastReplyAt: message.createdAt, participantIds: [message.senderId], latestReply: message,
  });
}

/** The thread was opened and read here: its replies are loaded and the read through them is accepted. */
function readThreadHere() {
  useMessageStore.setState({ channelMessages: { [THREAD]: [reply({ id: "reply-1", seq: 1, createdAt: "2026-07-12T00:00:00.000Z" })] } });
  socketHandler("read_state:updated")({ serverId: SERVER, scopeId: THREAD, maxReadSeq: 1, readStateVersion: 1 });
}

/** The Lounge row's count, as the sidebar reads it for someone who is not the Lounge's member. */
const rowUnread = (channelId = LOUNGE) => agentLoungeUnreadNow({ channelId, summaryUnread: 0, summaryMentioned: false, listedByServer: true, member: false }).unread;
const followedUnread = () => useThreadStore.getState().followedThreads.find((thread) => thread.threadChannelId === THREAD)?.unreadCount;

// ── Not live: outside the Lounge's room only the reply's own frame arrives ──

test("a reply in a followed Lounge thread raises the row's count from its own message:new, with no thread:updated", () => {
  messageNew(reply());
  assert.equal(rowUnread(), 1);
  messageNew(reply({ id: "reply-3", seq: 3 }));
  assert.equal(rowUnread(), 2, "each reply once");
  assert.equal(useThreadStore.getState().followedThreads[0]?.firstUnreadMessageId, "reply-2", "the first unread one is where it opens");
});

test("a reply that mentions the person lights the row's @", () => {
  messageNew(reply({ mentions: [{ type: "user", id: VIEWER, name: "me" }] }));
  assert.deepEqual(
    agentLoungeUnreadNow({ channelId: LOUNGE, summaryUnread: 0, summaryMentioned: false, listedByServer: true, member: false }),
    { unread: 1, mentioned: true },
  );
});

test("the person's own reply, and a reply in the thread they have on screen, raise nothing and reload nothing", async () => {
  messageNew(reply({ senderId: VIEWER }));
  assert.equal(rowUnread(), 0, "their own");
  useThreadStore.setState({ openThreadChannelId: THREAD, openParentMessageId: PARENT, openParentChannelId: LOUNGE, openThreadReady: true } as never);
  messageNew(reply({ id: "reply-3", seq: 3 }));
  assert.equal(rowUnread(), 0, "read where it is shown");
  // Not in the list either (a list of unread threads drops a read one): still nothing to ask for.
  useThreadStore.setState({ followedThreads: [] });
  messageNew(reply({ id: "reply-4", seq: 4, senderId: VIEWER }));
  await vi.advanceTimersByTimeAsync(AFTER_RELOADS_MS);
  assert.equal(followedListReads, 0);
});

// ── One owner: with the Lounge open both frames of a reply arrive, and it counts once ──

test("with the Lounge open, message:new and thread:updated of one reply count it once, in either order", () => {
  messageNew(reply());
  threadUpdated(reply());
  assert.equal(rowUnread(), 1, "message:new, then thread:updated");
  assert.equal(useThreadStore.getState().summaries[PARENT]?.unreadCount, 1, "the parent message's own count too");

  threadUpdated(reply({ id: "reply-3", seq: 3 }), 3);
  messageNew(reply({ id: "reply-3", seq: 3 }));
  assert.equal(rowUnread(), 2, "thread:updated, then message:new");
  assert.equal(useThreadStore.getState().summaries[PARENT]?.unreadCount, 2, "the parent message's own count, in that order too");
});

// ── Overcount: a thread read here counts from its loaded replies, and thread:updated added one more ──

test("a thread read here: a reply counts once, from its loaded replies, whether or not thread:updated arrives too", () => {
  readThreadHere();
  messageNew(reply());
  assert.equal(rowUnread(), 1, "outside the Lounge's room");
  threadUpdated(reply());
  assert.equal(rowUnread(), 1, "with the Lounge open: not 2");
  assert.equal(followedUnread(), 1);
});

// ── A thread the list does not have: the server followed it for the person, or it was read and dropped ──

test("a reply in a Lounge thread the followed list does not have reloads the list once for a burst, and its answer is the count", async () => {
  useThreadStore.setState({ followedThreads: [] });
  served.threads = [followed({ unreadCount: 2 })];
  messageNew(reply());
  messageNew(reply({ id: "reply-3", seq: 3 }));
  assert.equal(rowUnread(), 0, "nothing is made up before the server answers");
  await vi.advanceTimersByTimeAsync(AFTER_RELOADS_MS);
  assert.equal(followedListReads, 1);
  assert.equal(rowUnread(), 2);
});

test("someone pulled into a thread of a Lounge they hold nothing of gets its row: the followed list, then the DM list, are read", async () => {
  // Mentioned in a thread of an agent's Lounge they never opened and have no DM with: no row, no summary, not followed here.
  useChannelStore.setState({ loungeChannels: [] });
  useThreadStore.setState({ followedThreads: [] });
  served.threads = [followed({ unreadCount: 1, hasMention: true } as Partial<FollowedThread>)];
  served.dmList = { dms: [], lounges: [{ agentId: "agent-1", peerName: "nova", peerDisplayName: "Nova", peerAvatarUrl: null, lounge: { channelId: LOUNGE, joined: false, listed: true, unreadCount: 1, mentionCount: 1 } }] };
  messageNew(reply({ mentions: [{ type: "user", id: VIEWER, name: "me" }] }));
  await vi.advanceTimersByTimeAsync(AFTER_RELOADS_MS);
  assert.equal(followedListReads, 1);
  assert.equal(dmListReads, 1);
  const entry = useChannelStore.getState().dmlessLounges[0];
  assert.equal(entry?.lounge.channelId, LOUNGE);
  assert.equal(isAgentLoungeListed(entry?.lounge, undefined), true, "the sidebar lists it");
  assert.equal(rowUnread(), 1);
});

test("a second reply before the Lounge is known is not dropped: the thread is in the list, its Lounge in none, so the list is read again", async () => {
  // Pulled into a thread of a Lounge they hold nothing of. The DM list never comes to name it (its read may fail).
  useChannelStore.setState({ loungeChannels: [] });
  useThreadStore.setState({ followedThreads: [] });
  served.threads = [followed({ unreadCount: 1 })];
  messageNew(reply());
  await vi.advanceTimersByTimeAsync(AFTER_RELOADS_MS);
  assert.equal(followedUnread(), 1, "the first reply, by the reloaded list");
  assert.equal(useChannelStore.getState().dmlessLounges.length, 0, "the Lounge is still in no list");

  served.threads = [followed({ unreadCount: 2 })];
  messageNew(reply({ id: "reply-3", seq: 3 }));
  await vi.advanceTimersByTimeAsync(AFTER_RELOADS_MS);
  assert.equal(followedListReads, 2, "read again for it");
  assert.equal(followedUnread(), 2);

  // And every later one, while nothing names the Lounge.
  served.threads = [followed({ unreadCount: 3 })];
  messageNew(reply({ id: "reply-4", seq: 4 }));
  await vi.advanceTimersByTimeAsync(AFTER_RELOADS_MS);
  assert.equal(followedUnread(), 3);
});

test("a reply that arrives while the lists are still loading is not lost: the followed list is read for it", async () => {
  for (const loading of [{ dmsLoading: true }, { loading: true, channels: [] }]) {
    // The Lounge is known only by the DM list, which has not landed.
    useChannelStore.setState({ loungeChannels: [], loading: false, dmsLoading: false, channels: [GENERAL_ROW], ...loading });
    useThreadStore.setState({ followedThreads: [] });
    served.threads = [followed({ unreadCount: 1 })];
    const readsBefore = followedListReads;
    messageNew(reply({ id: `reply-${JSON.stringify(loading)}`, seq: 5 }));
    await vi.advanceTimersByTimeAsync(AFTER_RELOADS_MS);
    assert.equal(followedListReads, readsBefore + 1, JSON.stringify(loading));
    assert.equal(followedUnread(), 1, JSON.stringify(loading));
  }
});

test("a Lounge the stores know but the server does not list yet is listed by the reloaded followed list", async () => {
  useChannelStore.setState({ loungeChannels: [{ ...LOUNGE_ROW, listed: false }] });
  useThreadStore.setState({ followedThreads: [] });
  served.threads = [followed({ unreadCount: 1 })];
  messageNew(reply());
  await vi.advanceTimersByTimeAsync(AFTER_RELOADS_MS);
  assert.equal(useChannelStore.getState().loungeChannels[0]?.listed, true);
  assert.equal(rowUnread(), 1);
});

// ── Everything else is as it was ──

test("a thread of an ordinary channel still counts from thread:updated alone: its message:new adds nothing and reloads nothing", async () => {
  useThreadStore.setState({ followedThreads: [followed({ parentChannelId: GENERAL, parentChannelName: "general" })] });
  messageNew(reply({}, GENERAL));
  assert.equal(followedUnread(), 0, "message:new is not its owner");
  threadUpdated(reply({}, GENERAL));
  assert.equal(followedUnread(), 1);

  useThreadStore.setState({ followedThreads: [] });
  messageNew(reply({ id: "reply-3", seq: 3 }, GENERAL));
  await vi.advanceTimersByTimeAsync(AFTER_RELOADS_MS);
  assert.equal(followedListReads, 0);
});

test("a thread of a public channel the person has not joined is not an unknown Lounge: the channel list has its row, and no reply reloads anything", async () => {
  // GET /channels lists every public channel of the server, joined or not: only a Lounge, or a channel the list leaves out, is in none.
  const NOT_JOINED = "channel-not-joined";
  useChannelStore.setState({ channels: [GENERAL_ROW, { ...GENERAL_ROW, id: NOT_JOINED, name: "random", joined: false }] });
  useThreadStore.setState({ followedThreads: [] });
  for (let seq = 2; seq < 6; seq += 1) messageNew(reply({ id: `reply-${seq}`, seq }, NOT_JOINED));
  // Followed there too (the list had it): message:new is still not its owner.
  useThreadStore.setState({ followedThreads: [followed({ parentChannelId: NOT_JOINED, parentChannelName: "random" })] });
  messageNew(reply({ id: "reply-6", seq: 6 }, NOT_JOINED));
  await vi.advanceTimersByTimeAsync(AFTER_RELOADS_MS);
  assert.equal(followedListReads, 0);
  assert.equal(followedUnread(), 0);
});

test("a thread whose channel is in no list asks for nothing for a Guest or with Lounges off", async () => {
  useChannelStore.setState({ loungeChannels: [] });
  useThreadStore.setState({ followedThreads: [] });
  const elsewhere = () => messageNew(reply({ id: `reply-${Math.random()}`, seq: 9 }, "channel-unknown"));

  useServerStore.setState({ current: { ...useServerStore.getState().current!, role: "guest" } } as never);
  elsewhere();
  useServerStore.setState({ current: { ...useServerStore.getState().current!, role: "member" } } as never);
  resetServerFeatureFlagsForTests();
  elsewhere();
  await vi.advanceTimersByTimeAsync(AFTER_RELOADS_MS);
  assert.equal(followedListReads, 0);
});
