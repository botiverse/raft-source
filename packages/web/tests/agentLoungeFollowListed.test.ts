/**
 * Agent Lounge v0: the server lists a Lounge for a person once they follow a
 * thread there (`listed`), and says so only when the DM list is read. In
 * between, store/loungeFollowListing keeps the client's `listed` up with the
 * follows it learns of, in one place: the thread store's own record of a
 * follow (so every surface that follows is covered without knowing), a
 * message of the person's own, the followed-thread list, and the server's
 * frame for a follow made anywhere. A follow it cannot place asks for the DM
 * list again, and a DM list answer settles the listing (hydrateDmChannels)
 * unless a follow is newer than its request.
 */
import assert from "node:assert/strict";
import { vi } from "vitest";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true });

const { hydrateDmChannels, markLoungesListed, nextPatchSeq } = await import("../src/store/channelDomain");
const {
  DM_LIST_READ_DELAY_MS, __resetLoungeFollowListingForTests, followedConversationParent, noteLoungeThreadsFollowed, noteThreadFollowFrame,
} = await import("../src/store/loungeFollowListing");
const { followActivityThread } = await import("../src/components/thread/inboxRowActions");
const { runTaskBatch } = await import("../src/components/task/tasksPage/tasksBatch");
const { markRwAnswered, useRwFreshnessStore, resetRwFreshness } = await import("../src/store/rwFreshness");
const { AGENT_LOUNGE_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { useInboxStore } = await import("../src/store/inboxStore");
const { agentLoungeUnreadNow, isAgentLoungeListed } = await import("../src/components/agent/agentLounge");
const { useChannelStore } = await import("../src/store/channelStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { useServerStore } = await import("../src/store/serverStore");
const { useTaskStore } = await import("../src/store/taskStore");
const { useThreadStore } = await import("../src/store/threadStore");
const { default: api } = await import("../src/api/client");
type Channel = import("../src/store/channelStore").Channel;
type ChannelDomainState = import("../src/store/channelDomain").ChannelDomainState;
type DmlessLounge = import("../src/store/agentLoungeRequests").DmlessLounge;

const originalPost = api.post;
const originalGet = api.get;

const LOUNGE: Channel = {
  id: "lounge-1", serverId: "server-1", name: "_lounge-nova-ab12", description: null, type: "channel",
  createdAt: "2026-11-01T00:00:00.000Z", loungeAgentId: "agent-1", joined: false, listed: false,
};
const summary = (listed: boolean) => ({ channelId: "lounge-1", joined: false, listed, unreadCount: 0, mentionCount: 0 });
const DM: Channel = {
  id: "dm-1", serverId: "server-1", name: "dm-1", description: null, type: "dm", createdAt: "2026-11-01T00:00:00.000Z",
  peerType: "agent", peerId: "agent-1", lounge: summary(false),
};
const GENERAL: Channel = {
  id: "channel-1", serverId: "server-1", name: "general", description: null, type: "channel", createdAt: "2026-11-01T00:00:00.000Z", joined: true,
};

function state(overrides: Partial<ChannelDomainState> = {}): ChannelDomainState {
  return { channels: [GENERAL], dmChannels: [DM], loungeChannels: [LOUNGE], channelActivity: {}, ...overrides };
}

/**
 * The stores as after boot, for a member of a server with Lounges on: the
 * lists are in, the Lounge is known and not listed, and the followed-thread
 * list has been answered (empty).
 */
function seedStores(overrides: Partial<ChannelDomainState> = {}, { role = "member", flag = true }: { role?: string; flag?: boolean } = {}) {
  useServerStore.setState({ current: { id: "server-1", slug: "acme", name: "Acme", role } } as never);
  if (flag) setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  useChannelStore.setState({ channels: [GENERAL], dmChannels: [DM], loungeChannels: [LOUNGE], dmlessLounges: [], loading: false, dmsLoading: false, ...overrides });
  markRwAnswered("followed");
}

/** The server's frame for a thread's follow state, as `notification_prefs:updated` carries it. */
const followFrame = (threadChannelId: string, serverId = "server-1") => ({ type: "thread", serverId, scopeId: threadChannelId, level: "all", prefsVersion: 1 });

const listedNow = () => ({
  summary: useChannelStore.getState().dmChannels[0]?.lounge?.listed,
  row: useChannelStore.getState().loungeChannels[0]?.listed,
});
/** Whether the sidebar lists the Lounge, as it reads the stores. */
const sidebarLists = () => {
  const channels = useChannelStore.getState();
  return isAgentLoungeListed(channels.dmChannels[0]?.lounge ?? channels.dmlessLounges[0]?.lounge, channels.loungeChannels[0]);
};

/** Every GET /channels/dm from here on, answered by `answer`. Other reads answer an empty followed list. */
function serveDmList(answer: () => unknown): string[] {
  const asked: string[] = [];
  api.get = (async (url: string) => {
    asked.push(url);
    return url === "/channels/dm" ? { data: answer() } : { data: { threads: [] }, headers: {} };
  }) as typeof api.get;
  return asked;
}
const dmListReads = (asked: string[]) => asked.filter((url) => url === "/channels/dm").length;

/** The follow's POST is taken; the followed list it re-reads has nothing unread. */
function serverTakesFollows(): Array<{ url: string; body: unknown }> {
  const posts: Array<{ url: string; body: unknown }> = [];
  api.post = (async (url: string, body?: unknown) => { posts.push({ url, body }); return { data: { ok: true } }; }) as typeof api.post;
  api.get = (async () => ({ data: { threads: [] }, headers: {} })) as typeof api.get;
  return posts;
}

/** Lets the debounced DM list read run, and its answer land. */
async function afterDmListRead() {
  await vi.advanceTimersByTimeAsync(DM_LIST_READ_DELAY_MS);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  __resetLoungeFollowListingForTests();
  vi.useRealTimers();
  api.post = originalPost;
  api.get = originalGet;
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useTaskStore.setState(useTaskStore.getInitialState(), true);
  useInboxStore.setState(useInboxStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
  resetRwFreshness();
});

// ── The reducer ─────────────────────────────────────────────────────────────

test("a thread followed in a Lounge turns `listed` on the DM row's summary and on the Lounge's own row", () => {
  const next = markLoungesListed(state(), ["lounge-1"]);
  assert.equal(next.dmChannels[0]?.lounge?.listed, true);
  assert.equal(next.loungeChannels?.[0]?.listed, true);
  assert.equal(next.dmChannels[0]?.lounge?.unreadCount, 0, "the rest of the summary is kept");
  assert.equal(next.loungeFollowedAt, undefined, "one the followed list shows is not a follow made now");
  // Only one of the two is known: that one turns.
  assert.equal(markLoungesListed(state({ loungeChannels: [] }), ["lounge-1"]).dmChannels[0]?.lounge?.listed, true);
  assert.equal(markLoungesListed(state({ dmChannels: [] }), ["lounge-1"]).loungeChannels?.[0]?.listed, true);
});

test("nothing turns for another conversation, an already listed Lounge, or an older server's Lounge (no `listed` sent)", () => {
  const before = state();
  assert.equal(markLoungesListed(before, ["channel-1", "thread-9"]), before, "not a Lounge: the same state");
  assert.equal(markLoungesListed(before, ["channel-1"], 7), before, "nor is a follow there kept");
  assert.equal(markLoungesListed(before, []), before);
  const listed = markLoungesListed(before, ["lounge-1"]);
  assert.equal(markLoungesListed(listed, ["lounge-1"]), listed, "already listed: the same state");
  // An older server lists by `joined`: a `listed` made up here would switch its rules.
  const { listed: _row, ...olderRow } = LOUNGE;
  void _row;
  const older = state({ dmChannels: [{ ...DM, lounge: { channelId: "lounge-1", joined: false } }], loungeChannels: [olderRow] });
  assert.equal(markLoungesListed(older, ["lounge-1"]), older);
});

test("a follow made now is remembered for its Lounge, listed already or not", () => {
  assert.deepEqual(markLoungesListed(state(), ["lounge-1", "channel-1"], 7).loungeFollowedAt, { "lounge-1": 7 });
  const listed = state({ dmChannels: [{ ...DM, lounge: summary(true) }], loungeChannels: [{ ...LOUNGE, listed: true }] });
  assert.deepEqual(markLoungesListed(listed, ["lounge-1"], 9).loungeFollowedAt, { "lounge-1": 9 }, "another thread followed where one already was");
});

// ── A DM list answer settles the listing, both ways ─────────────────────────

test("a DM list answer is the freshest word: the Lounge's own row takes its summary's `listed`, on and off", () => {
  // Listed here once (a follow), since unfollowed: the answer says no, and the row goes with the summary.
  const onceListed = state({ dmChannels: [{ ...DM, lounge: summary(true) }], loungeChannels: [{ ...LOUNGE, listed: true }] });
  const off = hydrateDmChannels(onceListed, [{ ...DM, lounge: summary(false) }], []);
  assert.equal(off.dmChannels[0]?.lounge?.listed, false);
  assert.equal(off.loungeChannels?.[0]?.listed, false, "nothing keeps a `listed` the server took back");
  assert.equal(isAgentLoungeListed(off.dmChannels[0]?.lounge, off.loungeChannels?.[0]), false);
  // And on: a follow made on another device.
  const on = hydrateDmChannels(state(), [{ ...DM, lounge: summary(true) }], []);
  assert.equal(on.loungeChannels?.[0]?.listed, true);
});

test("a Lounge with no DM is unlisted by an answer that no longer names it, and left alone by an older server's bare array", () => {
  const entry: DmlessLounge = { agentId: "agent-1", peerName: "nova", peerDisplayName: "Nova", peerAvatarUrl: null, lounge: summary(true) };
  const listed = state({ dmChannels: [], dmlessLounges: [entry], loungeChannels: [{ ...LOUNGE, listed: true }] });
  const gone = hydrateDmChannels(listed, [], []);
  assert.deepEqual(gone.dmlessLounges, []);
  assert.equal(gone.loungeChannels?.[0]?.listed, false, "every listed Lounge is named: this one is not");
  const older = hydrateDmChannels(listed, [], null);
  assert.equal(older.dmlessLounges, listed.dmlessLounges, "it named none: as they were");
  assert.equal(older.loungeChannels, listed.loungeChannels);
});

test("an answer asked before a follow does not unlist the Lounge; one asked after settles it", () => {
  const requestSeq = nextPatchSeq();
  const followed = markLoungesListed(state(), ["lounge-1"], nextPatchSeq());
  const stale = hydrateDmChannels(followed, [{ ...DM, lounge: summary(false) }], [], requestSeq);
  assert.equal(stale.dmChannels[0]?.lounge?.listed, true, "the answer was worked out before the follow");
  assert.equal(stale.loungeChannels?.[0]?.listed, true);
  assert.deepEqual(Object.keys(stale.loungeFollowedAt ?? {}), ["lounge-1"], "still newer than any answer so far");
  const settled = hydrateDmChannels(stale, [{ ...DM, lounge: summary(false) }], [], nextPatchSeq());
  assert.equal(settled.dmChannels[0]?.lounge?.listed, false, "asked after it: the server's word");
  assert.equal(settled.loungeChannels?.[0]?.listed, false);
  assert.deepEqual(settled.loungeFollowedAt, {}, "and the follow is settled");
});

// ── One owner: the follow itself, whoever makes it ──────────────────────────

test("following from a message's menu lists the Lounge the message is in", async () => {
  seedStores();
  serverTakesFollows();
  useMessageStore.setState({ channelMessages: { "lounge-1": [{ id: "message-1", channelId: "lounge-1" }] } } as never);
  await useThreadStore.getState().followThread("message-1");
  assert.deepEqual(listedNow(), { summary: true, row: true });
});

test("following from the open thread's head lists its Lounge", async () => {
  seedStores();
  serverTakesFollows();
  useThreadStore.setState({ openParentMessageId: "message-1", openParentChannelId: "lounge-1" });
  await useThreadStore.getState().followThread("message-1");
  assert.deepEqual(listedNow(), { summary: true, row: true });
});

test("following a thread shown in its own window, which is not the store's open thread, lists its Lounge", async () => {
  seedStores();
  serverTakesFollows();
  // Another thread is the store's open one; the window's is known by its summary and the replies it loaded.
  useThreadStore.setState({
    openParentMessageId: "message-other", openParentChannelId: "channel-1", openThreadChannelId: "thread-other",
    summaries: { "message-1": { threadChannelId: "thread-1", replyCount: 1, lastReplyAt: null, participantIds: [], unreadCount: 0, firstUnreadMessageId: null } },
  });
  useMessageStore.setState({
    channelMessages: { "thread-1": [{ id: "reply-1", channelId: "thread-1", conversationContext: { channelType: "thread", parentChannelId: "lounge-1", parentMessageId: "message-1" } }] },
  } as never);
  assert.equal(followedConversationParent({ parentMessageId: "message-1" }), "lounge-1");
  await useThreadStore.getState().followThread("message-1");
  assert.deepEqual(listedNow(), { summary: true, row: true });
});

test("following a task's conversation from its dialog lists the Lounge the task is in", async () => {
  seedStores();
  const posts = serverTakesFollows();
  useThreadStore.setState({ taskModal: { parentMessageId: null, taskId: "task-1", parentChannelId: "lounge-1", threadChannelId: "task-conv-1" } } as never);
  await useThreadStore.getState().followTaskConversation("task-conv-1");
  assert.deepEqual(posts, [{ url: "/channels/threads/follow", body: { threadChannelId: "task-conv-1" } }]);
  assert.deepEqual(listedNow(), { summary: true, row: true });
});

test("following tasks from the tasks page, which writes the follow itself, lists their Lounge", async () => {
  seedStores();
  serverTakesFollows();
  const task = { id: "task-1", channelId: "lounge-1", conversationChannelId: "task-conv-1", status: "todo" };
  useTaskStore.setState({ serverTasks: [task] } as never);
  const outcome = await runTaskBatch({ kind: "follow" }, [task as never], { userId: "user-1", canAssign: false, canDeleteAny: false, canWriteChannel: () => true });
  assert.equal(outcome.done, 1);
  assert.deepEqual(listedNow(), { summary: true, row: true });
});

const activityRow = (parentChannelId: string) => ({ kind: "thread", threadChannelId: "thread-1", parentMessageId: "message-1", parentChannelId });

test("Activity's Follow again places the thread by its row: a Lounge's is listed at once, a channel's asks for nothing", async () => {
  seedStores();
  serverTakesFollows();
  useInboxStore.setState({ items: [activityRow("lounge-1")] as never });
  await followActivityThread(activityRow("lounge-1") as never);
  assert.deepEqual(listedNow(), { summary: true, row: true });

  seedStores();
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  serverTakesFollows();
  useInboxStore.setState({ items: [activityRow("channel-1")] as never });
  await followActivityThread(activityRow("channel-1") as never);
  const asked = serveDmList(() => []);
  await afterDmListRead();
  assert.equal(dmListReads(asked), 0, "an ordinary channel's thread: no DM list read");
  assert.deepEqual(listedNow(), { summary: false, row: false });
});

test("a follow the stores cannot place (nothing of the thread is loaded) reads the DM list, which lists the Lounge", async () => {
  seedStores();
  serverTakesFollows();
  await useThreadStore.getState().followThread("message-1");
  assert.deepEqual(listedNow(), { summary: false, row: false }, "not known here which channel the thread is in");
  const asked = serveDmList(() => ({ dms: [{ ...DM, lounge: summary(true) }], lounges: [] }));
  await afterDmListRead();
  assert.equal(dmListReads(asked), 1);
  assert.deepEqual(listedNow(), { summary: true, row: true }, "the server's answer, on the summary and on the row");
});

test("a follow the server refused lists nothing and asks for nothing", async () => {
  seedStores();
  api.post = (async () => { throw new Error("refused"); }) as typeof api.post;
  const asked = serveDmList(() => []);
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await assert.rejects(useThreadStore.getState().followThread("message-1"));
  } finally {
    console.error = originalConsoleError;
  }
  await afterDmListRead();
  assert.deepEqual(listedNow(), { summary: false, row: false });
  assert.equal(dmListReads(asked), 0);
});

test("a follow in an ordinary channel lists nothing and asks for nothing", async () => {
  seedStores();
  serverTakesFollows();
  useMessageStore.setState({ channelMessages: { "channel-1": [{ id: "message-9", channelId: "channel-1" }] } } as never);
  await useThreadStore.getState().followThread("message-9");
  const asked = serveDmList(() => []);
  await afterDmListRead();
  assert.deepEqual(listedNow(), { summary: false, row: false });
  assert.equal(dmListReads(asked), 0);
});

// ── Follow, unfollow, and what the next DM list says ────────────────────────

test("unfollowing the last thread there asks for the DM list: the row stays until its answer, then goes", async () => {
  seedStores();
  serverTakesFollows();
  useThreadStore.setState({
    openParentMessageId: "message-1", openParentChannelId: "lounge-1", openThreadChannelId: "thread-1",
    summaries: { "message-1": { threadChannelId: "thread-1", replyCount: 1, lastReplyAt: null, participantIds: [], unreadCount: 0, firstUnreadMessageId: null } },
  });
  await useThreadStore.getState().followThread("message-1");
  assert.equal(sidebarLists(), true);
  // The unfollow's own POST is answered; from here the DM list says the Lounge is not listed.
  const asked = serveDmList(() => ({ dms: [{ ...DM, lounge: summary(false) }], lounges: [] }));
  await useThreadStore.getState().unfollowThread("thread-1");
  assert.equal(sidebarLists(), true, "nothing here knows it was the last one");
  // The unfollow asks for the DM list by itself, with no frame from the server.
  await afterDmListRead();
  assert.equal(dmListReads(asked), 1);
  assert.deepEqual(listedNow(), { summary: false, row: false });
  assert.equal(sidebarLists(), false);
});

test("a DM list answer on its way when a thread is followed does not hide the row; the next one decides", async () => {
  seedStores();
  let answer!: (value: { data: unknown }) => void;
  api.get = ((url: string) => (url === "/channels/dm"
    ? new Promise((resolve) => { answer = resolve; })
    : Promise.resolve({ data: { threads: [] }, headers: {} }))) as typeof api.get;
  const read = useChannelStore.getState().loadDMChannels();
  // Followed while that read is out: its answer was worked out before.
  noteLoungeThreadsFollowed(["lounge-1"]);
  assert.equal(sidebarLists(), true);
  answer({ data: { dms: [{ ...DM, lounge: summary(false) }], lounges: [] } });
  await read;
  assert.deepEqual(listedNow(), { summary: true, row: true }, "an older answer does not undo the follow");
  // A read asked after the follow is the server's word again.
  serveDmList(() => ({ dms: [{ ...DM, lounge: summary(false) }], lounges: [] }));
  await useChannelStore.getState().loadDMChannels();
  assert.deepEqual(listedNow(), { summary: false, row: false });
});

// ── A follow made elsewhere, and a Lounge this client has no trace of ───────

test("the server's frame for a thread followed elsewhere reads the DM list for a Lounge's thread, not for a channel's", async () => {
  seedStores();
  useThreadStore.setState({ followedThreads: [
    { threadChannelId: "thread-1", parentMessageId: "message-1", parentChannelId: "lounge-1", unreadCount: 0 },
    { threadChannelId: "thread-2", parentMessageId: "message-2", parentChannelId: "channel-1", unreadCount: 0 },
  ] as never });
  const asked = serveDmList(() => ({ dms: [{ ...DM, lounge: summary(true) }], lounges: [] }));
  noteThreadFollowFrame(followFrame("thread-2"));
  await afterDmListRead();
  assert.equal(dmListReads(asked), 0, "a channel's thread lists nothing");
  noteThreadFollowFrame(followFrame("thread-1"));
  noteThreadFollowFrame(followFrame("thread-1"));
  await afterDmListRead();
  assert.equal(dmListReads(asked), 1, "a burst is one read");
  assert.deepEqual(listedNow(), { summary: true, row: true });
});

test("a followed thread in a Lounge this client holds nothing of reads the DM list once, and its answer brings the row", async () => {
  // The last DM list answer was the object that names such Lounges: this server says `listed`.
  seedStores({ dmChannels: [], loungeChannels: [], dmListAnswer: { seq: 0, namesLounges: true } });
  const entry = { agentId: "agent-2", peerType: "agent", peerName: "kirby", peerDisplayName: "Kirby", peerAvatarUrl: null, lounge: { ...summary(true), channelId: "lounge-2", unreadCount: 1 } };
  const asked = serveDmList(() => ({ dms: [], lounges: [entry] }));
  const thread = (unreadCount: number) => ({ threadChannelId: "thread-7", parentMessageId: "message-7", parentChannelId: "lounge-2", unreadCount });
  useThreadStore.setState({ followedThreads: [thread(1)] as never });
  await afterDmListRead();
  assert.equal(dmListReads(asked), 1);
  assert.equal(useChannelStore.getState().dmlessLounges[0]?.lounge.channelId, "lounge-2", "listed by the server's answer");
  // The list changes again and again: the Lounge is placed now, nothing more is asked.
  useThreadStore.setState({ followedThreads: [thread(2)] as never });
  await afterDmListRead();
  assert.equal(dmListReads(asked), 1);
});

test("a followed thread whose channel stays unknown after that read (no Lounge of this person's) is not asked for again", async () => {
  seedStores();
  const asked = serveDmList(() => ({ dms: [DM], lounges: [] }));
  const thread = (unreadCount: number) => ({ threadChannelId: "thread-8", parentMessageId: "message-8", parentChannelId: "task-conversation-8", unreadCount });
  useThreadStore.setState({ followedThreads: [thread(1)] as never });
  await afterDmListRead();
  assert.equal(dmListReads(asked), 1);
  useThreadStore.setState({ followedThreads: [thread(2)] as never });
  useChannelStore.setState({ channels: [GENERAL, { ...GENERAL, id: "channel-2" }] });
  await afterDmListRead();
  assert.equal(dmListReads(asked), 1, "no loop");
});

test("followed threads that land before the lists ask for nothing until the lists are in", async () => {
  seedStores({ dmChannels: [], loungeChannels: [], dmsLoading: true });
  const asked = serveDmList(() => ({ dms: [], lounges: [] }));
  useThreadStore.setState({ followedThreads: [{ threadChannelId: "thread-1", parentMessageId: "message-1", parentChannelId: "lounge-1", unreadCount: 1 }] as never });
  await afterDmListRead();
  assert.equal(dmListReads(asked), 0, "the boot's own read is on its way");
  // The list lands with the Lounge on the agent's DM row, not listed yet: the followed thread lists it.
  useChannelStore.setState({ dmChannels: [DM], dmsLoading: false });
  assert.equal(useChannelStore.getState().dmChannels[0]?.lounge?.listed, true);
  await afterDmListRead();
  assert.equal(dmListReads(asked), 0);
});

// ── A message of the person's own ───────────────────────────────────────────

test("a message of your own lists the Lounge: a reply in one of its threads, or a message in the Lounge itself", async () => {
  for (const sent of [
    { id: "reply-1", channelId: "thread-1", conversationContext: { channelType: "thread", parentChannelId: "lounge-1", parentMessageId: "message-1" } },
    { id: "message-2", channelId: "lounge-1" },
  ]) {
    seedStores();
    api.post = (async () => ({ data: { ...sent, seq: 5, senderType: "user", senderId: "user-1", content: "hi", createdAt: "2026-11-02T00:00:00.000Z" } })) as typeof api.post;
    await useMessageStore.getState().sendMessage(sent.channelId, "hi");
    await vi.dynamicImportSettled();
    assert.deepEqual(listedNow(), { summary: true, row: true }, `sent in ${sent.channelId}`);
  }
});

test("a reply in the open thread lists its Lounge when the answer does not say where the thread hangs", async () => {
  seedStores();
  useThreadStore.setState({ openThreadChannelId: "thread-1", openParentChannelId: "lounge-1" });
  api.post = (async () => ({ data: { id: "reply-2", channelId: "thread-1", seq: 6, senderType: "user", senderId: "user-1", content: "hi", createdAt: "2026-11-02T00:00:00.000Z" } })) as typeof api.post;
  await useMessageStore.getState().sendMessage("thread-1", "hi");
  await vi.dynamicImportSettled();
  assert.deepEqual(listedNow(), { summary: true, row: true });
});

test("a message anywhere else lists nothing", async () => {
  seedStores();
  api.post = (async () => ({ data: { id: "message-3", channelId: "channel-1", seq: 7, senderType: "user", senderId: "user-1", content: "hi", createdAt: "2026-11-02T00:00:00.000Z" } })) as typeof api.post;
  await useMessageStore.getState().sendMessage("channel-1", "hi");
  await vi.dynamicImportSettled();
  assert.deepEqual(listedNow(), { summary: false, row: false });
});

// ── The followed-thread list as the Lounge's live unread ────────────────────

const UNREAD_SOURCE = { channelId: "lounge-1", summaryUnread: 5, summaryMentioned: true, listedByServer: true, member: false };
const followedAnswer = (unreadCount: number) => ({
  data: { threads: [{ threadChannelId: "thread-1", parentMessageId: "message-1", parentChannelId: "lounge-1", unreadCount, lastReplyAt: null, latestActivitySeq: null }] },
  headers: {},
});
const answered = () => useRwFreshnessStore.getState().surfaces.followed.answered;

test("the followed-thread list is the Lounge's live unread from the answer the store kept, and stays so through a failed read", async () => {
  seedStores();
  resetRwFreshness();
  // The copy saved on the last visit is not an answer: the summary's snapshot is shown, not its 9.
  useThreadStore.setState({ followedThreads: followedAnswer(9).data.threads as never });
  assert.equal(answered(), false);
  assert.deepEqual(agentLoungeUnreadNow(UNREAD_SOURCE), { unread: 5, mentioned: true }, "the summary's snapshot");

  api.get = (async () => followedAnswer(2)) as typeof api.get;
  await useThreadStore.getState().loadFollowedThreads();
  assert.equal(answered(), true);
  assert.deepEqual(agentLoungeUnreadNow(UNREAD_SOURCE), { unread: 2, mentioned: false }, "the live threads, not 5 + 2");

  // The person reads the thread: the count falls with it, the summary untouched.
  useThreadStore.getState().clearThreadUnreadLocally("thread-1");
  assert.deepEqual(agentLoungeUnreadNow(UNREAD_SOURCE), { unread: 0, mentioned: false });

  // A later read fails: what the client holds is still the answered list, not the snapshot again.
  api.get = (async () => { throw Object.assign(new Error("overloaded"), { response: { status: 503, data: { code: "rw_overloaded" }, headers: {} } }); }) as typeof api.get;
  await useThreadStore.getState().loadFollowedThreads();
  assert.equal(answered(), true);
  assert.deepEqual(agentLoungeUnreadNow(UNREAD_SOURCE), { unread: 0, mentioned: false });

  // Another server: the read starts over.
  resetRwFreshness(["followed"]);
  assert.equal(answered(), false);
});

test("an answer the store drops (a newer read was asked meanwhile) is not an answer: the summary stays until one is kept", async () => {
  seedStores();
  resetRwFreshness();
  const answers: Array<(value: unknown) => void> = [];
  api.get = (() => new Promise((resolve) => { answers.push(resolve); })) as typeof api.get;
  const first = useThreadStore.getState().loadFollowedThreads();
  const second = useThreadStore.getState().loadFollowedThreads();
  // The older read answers after the newer one was asked: it is dropped, and nothing was stored.
  answers[0]!(followedAnswer(2));
  await first;
  assert.deepEqual(useThreadStore.getState().followedThreads, []);
  assert.equal(answered(), false, "the transport saw an answer; the store kept none");
  assert.deepEqual(agentLoungeUnreadNow(UNREAD_SOURCE), { unread: 5, mentioned: true }, "not 0 from an empty list");
  answers[1]!(followedAnswer(3));
  await second;
  assert.equal(answered(), true);
  assert.deepEqual(agentLoungeUnreadNow(UNREAD_SOURCE), { unread: 3, mentioned: false });
});

test("a read of the followed-thread list that fails from the start is not an answer", async () => {
  seedStores();
  resetRwFreshness();
  api.get = (async () => { throw new Error("offline"); }) as typeof api.get;
  await useThreadStore.getState().loadFollowedThreads();
  assert.equal(answered(), false);
  assert.deepEqual(agentLoungeUnreadNow(UNREAD_SOURCE), { unread: 5, mentioned: true });
});

test("a followed task conversation there lists the Lounge too, as the server's `listed` does, and adds nothing to its unread", async () => {
  seedStores();
  const task = { ...followedAnswer(4).data.threads[0], threadChannelId: "task-1", conversationKind: "task" };
  api.get = (async () => ({ data: { threads: [task] }, headers: {} })) as typeof api.get;
  await useThreadStore.getState().loadFollowedThreads();
  assert.deepEqual(listedNow(), { summary: true, row: true });
  assert.deepEqual(agentLoungeUnreadNow(UNREAD_SOURCE), { unread: 0, mentioned: false }, "a task conversation keeps its own count");
});

// ── The extra DM list read is asked only where its answer could matter ──────

/** A followed thread in a conversation the stores cannot place, noted now. */
function followUnplaceableThread() {
  useThreadStore.setState({ followedThreads: [{ threadChannelId: "thread-7", parentMessageId: "message-7", parentChannelId: "lounge-unknown", unreadCount: 1 }] as never });
}

test("a Guest, a server with Lounges off, and a server that does not say `listed` are never asked for the DM list", async () => {
  const asksNothing = async (why: string) => {
    const asked = serveDmList(() => []);
    followUnplaceableThread();
    await useThreadStore.getState().followThread("message-nowhere").catch(() => {});
    noteThreadFollowFrame(followFrame("thread-nowhere"));
    await afterDmListRead();
    assert.equal(dmListReads(asked), 0, why);
    useThreadStore.setState(useThreadStore.getInitialState(), true);
    resetServerFeatureFlagsForTests();
  };
  seedStores({}, { role: "guest" });
  api.post = (async () => ({ data: { ok: true } })) as typeof api.post;
  await asksNothing("a Guest has no Lounge");
  seedStores({}, { flag: false });
  await asksNothing("Lounges are off on this server");
  // An older server: no summary carries `listed`, and its DM list answer was the bare array.
  const { listed: _listed, ...olderRow } = LOUNGE;
  void _listed;
  seedStores({ dmChannels: [{ ...DM, lounge: { channelId: "lounge-1", joined: false } }], loungeChannels: [olderRow], dmListAnswer: { seq: 0, namesLounges: false } });
  await asksNothing("the server does not say `listed`");
  // The same events on a server that does, for a member with Lounges on: one read.
  seedStores();
  const asked = serveDmList(() => ({ dms: [DM], lounges: [] }));
  followUnplaceableThread();
  await afterDmListRead();
  assert.equal(dmListReads(asked), 1);
});

test("a followed thread inside a task's conversation counts in the task's channel: a Lounge is listed, a channel is nothing, and neither asks", async () => {
  const threadInTask = { threadChannelId: "thread-in-task", parentMessageId: "message-in-task", parentChannelId: "task-conv-1", unreadCount: 1 };
  // The task lives in the Lounge: the server counts its conversation's threads for `listed`, and so does the web.
  seedStores();
  useTaskStore.setState({ serverTasks: [{ id: "task-1", channelId: "lounge-1", conversationChannelId: "task-conv-1", status: "todo" }] } as never);
  let asked = serveDmList(() => ({ dms: [DM], lounges: [] }));
  useThreadStore.setState({ followedThreads: [threadInTask] as never });
  assert.deepEqual(listedNow(), { summary: true, row: true }, "listed at once, through the task");
  await afterDmListRead();
  assert.equal(dmListReads(asked), 0, "no read: the stores placed it");

  // The task lives in an ordinary channel: nothing to list, nothing to ask.
  __resetLoungeFollowListingForTests();
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  seedStores();
  useTaskStore.setState({ serverTasks: [{ id: "task-1", channelId: "channel-1", conversationChannelId: "task-conv-1", status: "todo" }] } as never);
  asked = serveDmList(() => ({ dms: [DM], lounges: [] }));
  useThreadStore.setState({ followedThreads: [threadInTask] as never });
  await afterDmListRead();
  assert.deepEqual(listedNow(), { summary: false, row: false });
  assert.equal(dmListReads(asked), 0);
});

test("a followed thread inside a task's conversation the stores do not know asks for the DM list once, whose answer lists the Lounge", async () => {
  seedStores();
  const asked = serveDmList(() => ({ dms: [{ ...DM, lounge: summary(true) }], lounges: [] }));
  const thread = (unreadCount: number) => ({ threadChannelId: "thread-in-task", parentMessageId: "message-in-task", parentChannelId: "task-conv-unknown", unreadCount });
  useThreadStore.setState({ followedThreads: [thread(1)] as never });
  assert.deepEqual(listedNow(), { summary: false, row: false }, "which channel the task is in is not known here");
  await afterDmListRead();
  assert.equal(dmListReads(asked), 1);
  assert.deepEqual(listedNow(), { summary: true, row: true }, "the server counted it");
  useThreadStore.setState({ followedThreads: [thread(2)] as never });
  await afterDmListRead();
  assert.equal(dmListReads(asked), 1, "once");
});

test("the server's frame and an unfollow for a thread inside a Lounge's task read the DM list; inside a channel's task they do not", async () => {
  const inTask = (taskChannelId: string) => {
    seedStores();
    useTaskStore.setState({ serverTasks: [{ id: "task-1", channelId: taskChannelId, conversationChannelId: "task-conv-1", status: "todo" }] } as never);
    useThreadStore.setState({
      openParentMessageId: "message-in-task", openParentChannelId: "task-conv-1", openThreadChannelId: "thread-in-task",
      summaries: { "message-in-task": { threadChannelId: "thread-in-task", replyCount: 1, lastReplyAt: null, participantIds: [], unreadCount: 0, firstUnreadMessageId: null } },
    });
  };
  inTask("channel-1");
  let asked = serveDmList(() => ({ dms: [DM], lounges: [] }));
  api.post = (async () => ({ data: { ok: true } })) as typeof api.post;
  noteThreadFollowFrame(followFrame("thread-in-task"));
  await useThreadStore.getState().unfollowThread("thread-in-task");
  await afterDmListRead();
  assert.equal(dmListReads(asked), 0, "a channel's task");

  __resetLoungeFollowListingForTests();
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  inTask("lounge-1");
  asked = serveDmList(() => ({ dms: [DM], lounges: [] }));
  noteThreadFollowFrame(followFrame("thread-in-task"));
  await afterDmListRead();
  assert.equal(dmListReads(asked), 1, "the frame, for a Lounge's task");
  await useThreadStore.getState().unfollowThread("thread-in-task");
  await afterDmListRead();
  assert.equal(dmListReads(asked), 2, "the unfollow, for a Lounge's task");
});

test("a DM list read that fails is asked once more for the same conversation, and no more", async () => {
  seedStores();
  const asked: string[] = [];
  api.get = (async (url: string) => {
    asked.push(url);
    if (url === "/channels/dm") throw new Error("offline");
    return { data: { threads: [] }, headers: {} };
  }) as typeof api.get;
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    const thread = (unreadCount: number) => ({ threadChannelId: "thread-7", parentMessageId: "message-7", parentChannelId: "lounge-unknown", unreadCount });
    useThreadStore.setState({ followedThreads: [thread(1)] as never });
    await afterDmListRead();
    assert.equal(dmListReads(asked), 1, "asked, and it failed");
    useThreadStore.setState({ followedThreads: [thread(2)] as never });
    await afterDmListRead();
    assert.equal(dmListReads(asked), 2, "one retry");
    useThreadStore.setState({ followedThreads: [thread(3)] as never });
    await afterDmListRead();
    assert.equal(dmListReads(asked), 2, "not a third time");
  } finally {
    console.error = originalConsoleError;
  }
});

test("the saved copy of the followed list does not list a Lounge; the server's answer of it does", async () => {
  seedStores();
  resetRwFreshness();
  // Seeded from the last visit: it still shows a thread this person unfollowed on another device since.
  useThreadStore.setState({ followedThreads: followedAnswer(1).data.threads as never });
  assert.deepEqual(listedNow(), { summary: false, row: false }, "not yet the server's word");
  // The fresh DM list says the Lounge is not listed, and the stale copy does not list it again.
  serveDmList(() => ({ dms: [{ ...DM, lounge: summary(false) }], lounges: [] }));
  await useChannelStore.getState().loadDMChannels();
  assert.deepEqual(listedNow(), { summary: false, row: false });
  // The followed list is answered without that thread: still not listed.
  api.get = (async () => ({ data: { threads: [] }, headers: {} })) as typeof api.get;
  await useThreadStore.getState().loadFollowedThreads();
  assert.deepEqual(listedNow(), { summary: false, row: false });
  // Answered with a thread there: listed.
  api.get = (async () => followedAnswer(1)) as typeof api.get;
  await useThreadStore.getState().loadFollowedThreads();
  assert.deepEqual(listedNow(), { summary: true, row: true });
});

test("a followed list read again after a follow, answered once the person is on another server, is neither stored nor that server's answer", async () => {
  seedStores();
  resetRwFreshness();
  api.post = (async () => ({ data: { ok: true } })) as typeof api.post;
  let answer!: (value: unknown) => void;
  api.get = (() => new Promise((resolve) => { answer = resolve; })) as typeof api.get;
  useThreadStore.setState({ openParentMessageId: "message-1", openParentChannelId: "lounge-1" });
  const follow = useThreadStore.getState().followThread("message-1");
  await vi.waitFor(() => assert.ok(answer, "the followed list is being read again"));
  useServerStore.setState((state) => ({ serverEpoch: state.serverEpoch + 1 }));
  answer(followedAnswer(3));
  await follow;
  assert.deepEqual(useThreadStore.getState().followedThreads, [], "the other server's list is not stored");
  assert.equal(answered(), false, "nor is this server's read answered by it");
});

test("a DM list read asked for an unfollow that fails is asked once more by itself, and no more", async () => {
  seedStores();
  api.post = (async () => ({ data: { ok: true } })) as typeof api.post;
  useThreadStore.setState({
    openParentMessageId: "message-1", openParentChannelId: "lounge-1", openThreadChannelId: "thread-1",
    summaries: { "message-1": { threadChannelId: "thread-1", replyCount: 1, lastReplyAt: null, participantIds: [], unreadCount: 0, firstUnreadMessageId: null } },
  });
  api.get = (async () => ({ data: { threads: [] }, headers: {} })) as typeof api.get;
  await useThreadStore.getState().followThread("message-1");
  assert.equal(sidebarLists(), true);
  // The DM list fails once, then says the Lounge is not listed.
  const asked: string[] = [];
  let fails = 1;
  api.get = (async (url: string) => {
    asked.push(url);
    if (url !== "/channels/dm") return { data: { threads: [] }, headers: {} };
    if (fails-- > 0) throw new Error("offline");
    return { data: { dms: [{ ...DM, lounge: summary(false) }], lounges: [] } };
  }) as typeof api.get;
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await useThreadStore.getState().unfollowThread("thread-1");
    await afterDmListRead();
    assert.equal(dmListReads(asked), 1, "asked, and it failed");
    assert.equal(sidebarLists(), true, "nothing was answered");
    await afterDmListRead();
    assert.equal(dmListReads(asked), 2, "asked once more, with no new event");
    assert.equal(sidebarLists(), false, "the row goes without a reconnect");

    // Failing both times: the second failure asks for nothing.
    useChannelStore.setState({ dmChannels: [{ ...DM, lounge: summary(true) }], loungeChannels: [{ ...LOUNGE, listed: true }] });
    useThreadStore.setState({ followOverrides: {} });
    asked.length = 0;
    fails = 5;
    await useThreadStore.getState().followThread("message-1");
    await useThreadStore.getState().unfollowThread("thread-1");
    await afterDmListRead();
    await afterDmListRead();
    await afterDmListRead();
    assert.equal(dmListReads(asked), 2, "one read and one retry, not a loop");
  } finally {
    console.error = originalConsoleError;
  }
});
