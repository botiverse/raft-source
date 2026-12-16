/**
 * #proj-deploy:#102: a `thread:updated` for a thread the followed-thread list
 * does not hold reloads that list only when the reply could add the thread to
 * it (followedNotListed.ts). Where this client cannot tell, the thread's own
 * summary is asked for, batched per parent channel; a thread the server says
 * is followed still reaches the list (one coalesced reload).
 */
import assert from "node:assert/strict";
import type { Message } from "../src/store/messageStore";
import type { FollowedThread } from "../src/store/threadStore";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true });

const { useInboxStore, requestInboxBackgroundRefresh, cancelInboxBackgroundRefresh } = await import("../src/store/inboxStore");
const { resetInboxRowPositionForTests } = await import("../src/store/inboxRowPosition");
const { resetUnfollowedThreadReplyForTests } = await import("../src/store/inboxUnfollowedThreadReply");
const { FOLLOWED_SUMMARY_ASK_DELAY_MAX_MS, FOLLOWED_SUMMARY_ASK_IDS_MAX } = await import("../src/store/followedNotListed");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { useChannelStore } = await import("../src/store/channelStore");
const { useThreadStore } = await import("../src/store/threadStore");
const { buildMainLayoutSocketBindings, __cancelFollowedThreadsRefreshForTests } = await import("../src/store/socketBridge");
const { resetServerFeatureFlagsForTests } = await import("../src/store/serverFeatureFlags");
const { default: api } = await import("../src/api/client");

const SERVER = "server-102";
const ME = "user-me";
const CHANNEL = "channel-102";
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

type Summary = { threadChannelId: string; replyCount: number; lastReplyAt: string | null; participantIds: string[]; unreadCount: number; firstUnreadMessageId: string | null; followed?: boolean };

let followedReads: Array<Record<string, string> | undefined> = [];
let summaryReads: Array<{ url: string; ids: string; trigger?: string }> = [];
/** What GET /channels/:id/threads answers, by parent message id; `fail` throws. */
let summaryAnswer: Record<string, Partial<Summary>> | "fail" = {};
/** Set: summary reads wait for it (to count reads in flight). */
let summaryGate: Promise<void> | null = null;
let summaryInFlight = 0;
let summaryInFlightMax = 0;
let followedServed: FollowedThread[] = [];

const thread = (n: number) => ({ parentMessageId: `parent-${n}`, threadChannelId: `thread-${n}` });

function followedEntry(n: number): FollowedThread {
  return {
    threadChannelId: `thread-${n}`, parentMessageId: `parent-${n}`, parentChannelId: CHANNEL, parentChannelName: "general",
    parentChannelType: "channel", parentMessagePreview: "parent", parentMessageSenderType: "user", parentMessageSenderId: "user-2",
    parentInHistory: true, repliesInHistory: true, latestActivitySeq: "50", replyCount: 2, lastReplyAt: "2026-12-14T09:15:00.000Z",
    unreadCount: 1, hasMention: false, firstUnreadMessageId: `reply-${n}`, taskNumber: null, taskStatus: null, taskClaimedByName: null,
  };
}

function served(n: number, followed: boolean | undefined): Summary {
  return {
    threadChannelId: `thread-${n}`, replyCount: 2, lastReplyAt: "2026-12-14T09:15:00.000Z", participantIds: ["user-2", "user-3"],
    unreadCount: followed ? 1 : 0, firstUnreadMessageId: null, ...(followed === undefined ? {} : { followed }),
  };
}

function reply(n: number, overrides: Partial<Message> = {}, channelId = CHANNEL): Message {
  return {
    id: `reply-${n}-${Math.random()}`, channelId: `thread-${n}`, seq: 51, content: "a reply", senderType: "user", senderId: "user-3", senderName: "bob",
    createdAt: "2026-12-14T09:15:00.000Z",
    conversationContext: { channelType: "thread", parentMessageId: `parent-${n}`, parentChannelId: channelId, parentChannelType: "channel" },
    ...overrides,
  } as Message;
}

/** The parent message of thread n, loaded in its channel, by user-2 (not this person). */
function loadParent(n: number) {
  useMessageStore.setState({ channelMessages: { [CHANNEL]: [{ id: `parent-${n}`, channelId: CHANNEL, seq: 1, content: "p", senderType: "user", senderId: "user-2", senderName: "a", createdAt: "2026-12-14T09:00:00.000Z" }] } } as never);
}

function reset(opts: { summaries?: Record<string, Summary>; followed?: FollowedThread[] } = {}) {
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
  resetUnfollowedThreadReplyForTests();
  __cancelFollowedThreadsRefreshForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never, serverEpoch: 1 } as never);
  // Another channel is open, so a live reply is unread; the parent channel's messages are not loaded.
  useMessageStore.setState({ currentUserId: ME, currentChannelId: "channel-open", unreadCounts: {}, channelMessages: {} } as never);
  useChannelStore.setState({ channels: [{ id: CHANNEL, name: "general", type: "channel", description: null, createdAt: "2026-01-01T00:00:00.000Z" }] as never, dmChannels: [] });
  useThreadStore.setState({ followedThreads: opts.followed ?? [], followOverrides: {}, summaries: opts.summaries ?? {} } as never);
  useInboxStore.setState({
    items: [], groups: [], filter: "unread", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: 0, allCount: 0,
    totalUnreadCount: 0, activeUnreadCount: 0, hasAcceptedWindow: true, savedWindow: false,
  });
  followedReads = [];
  summaryReads = [];
  summaryAnswer = {};
  summaryGate = null;
  summaryInFlight = 0;
  summaryInFlightMax = 0;
  followedServed = [];
  api.post = (async () => ({ data: {}, headers: {} })) as typeof api.post;
  api.get = (async (url: string, config?: { params?: { parentMessageIds?: string }; headers?: Record<string, string> }) => {
    if (url === "/channels/threads/followed") {
      followedReads.push(config?.headers);
      return { data: { threads: followedServed }, headers: {} };
    }
    if (/^\/channels\/[^/]+\/threads$/.test(url)) {
      summaryReads.push({ url, ids: config?.params?.parentMessageIds ?? "", trigger: config?.headers?.["X-Raft-Fetch-Trigger"] });
      summaryInFlight += 1;
      summaryInFlightMax = Math.max(summaryInFlightMax, summaryInFlight);
      try { if (summaryGate) await summaryGate; } finally { summaryInFlight -= 1; }
      if (summaryAnswer === "fail") throw new Error("503");
      const answer = summaryAnswer;
      const ids = (config?.params?.parentMessageIds ?? "").split(",");
      return { data: Object.fromEntries(ids.filter((id) => answer[id]).map((id) => [id, answer[id]])), headers: {} };
    }
    return { data: { items: [], totalCount: 0, totalUnreadCount: 0, activeUnreadCount: 0, hasMore: false }, headers: {} };
  }) as typeof api.get;
  vi.useFakeTimers();
}

function restore() {
  api.get = originalGet;
  api.post = originalPost;
  vi.useRealTimers();
  cancelInboxBackgroundRefresh();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
  resetUnfollowedThreadReplyForTests();
  __cancelFollowedThreadsRefreshForTests();
  triggerServerReset();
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

function threadUpdated(n: number, overrides: Partial<Message> = {}, channelId = CHANNEL) {
  const latestReply = reply(n, overrides, channelId);
  socketHandler("thread:updated")({
    ...thread(n), replyCount: 2, lastReplyAt: latestReply.createdAt, participantIds: ["user-2", "user-3"], latestReply,
  });
}

/** This person followed thread n on another device: the server's frame. */
let prefsVersion = 0;
function followedElsewhere(n: number) {
  prefsVersion += 1;
  socketHandler("notification_prefs:updated")({ type: "thread", serverId: SERVER, scopeId: `thread-${n}`, level: "all", prefsVersion });
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(FOLLOWED_SUMMARY_ASK_DELAY_MAX_MS * 2);
  await vi.advanceTimersByTimeAsync(FOLLOWED_SUMMARY_ASK_DELAY_MAX_MS * 2);
}

const followedIds = () => useThreadStore.getState().followedThreads.map((t) => t.threadChannelId);

test("replies into 5 threads of unknown follow state: one summary read for all of them, no followed-list read when none is followed", async () => {
  reset();
  summaryAnswer = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`parent-${n}`, served(n, false)]));
  try {
    for (const n of [1, 2, 3, 4, 5]) threadUpdated(n);
    await settle();
    assert.deepEqual(summaryReads.map((read) => read.ids), ["parent-1,parent-2,parent-3,parent-4,parent-5"]);
    assert.equal(summaryReads[0]?.trigger, "followed_not_listed_ask", "its own trigger, apart from the list reload's");
    assert.deepEqual(followedReads, [], "no whole-list read");
    assert.equal(useThreadStore.getState().summaries["parent-3"]?.followed, false, "the answer is kept");
  } finally { restore(); }
});

test("a late not-followed answer does not overwrite a follow set after the read was queued", async () => {
  reset({ summaries: { "parent-1": served(1, undefined) } });
  loadParent(1);
  let open!: () => void;
  summaryGate = new Promise<void>((resolve) => { open = resolve; });
  summaryAnswer = { "parent-1": served(1, false) };
  try {
    threadUpdated(1);
    await settle();
    assert.equal(summaryReads.length, 1, "the read is in flight");
    threadUpdated(1, { senderId: ME });
    await settle();
    assert.equal(useThreadStore.getState().summaries["parent-1"]?.followed, true, "my own reply follows me");
    open();
    await settle();
    assert.equal(useThreadStore.getState().summaries["parent-1"]?.followed, true, "the late false answer is dropped");
  } finally { restore(); }
});

test("a thread answered not followed: later replies there read nothing at all", async () => {
  reset();
  summaryAnswer = { "parent-1": served(1, false) };
  try {
    threadUpdated(1);
    await settle();
    assert.equal(summaryReads.length, 1);
    for (let i = 0; i < 10; i += 1) threadUpdated(1);
    await settle();
    assert.equal(summaryReads.length, 1, "no second summary read");
    assert.deepEqual(followedReads, []);
  } finally { restore(); }
});

test("one of the threads is followed after all: one coalesced list reload, and the thread appears (no data loss)", async () => {
  reset();
  summaryAnswer = { "parent-1": served(1, false), "parent-2": served(2, true), "parent-3": served(3, false) };
  followedServed = [followedEntry(2)];
  try {
    for (const n of [1, 2, 3, 2, 2]) threadUpdated(n);
    await settle();
    assert.equal(summaryReads.length, 1);
    assert.equal(followedReads.length, 1, "one list reload");
    assert.equal(followedReads[0]?.["X-Raft-Fetch-Trigger"], "followed_not_listed");
    assert.deepEqual(followedIds(), ["thread-2"]);
  } finally { restore(); }
});

test("a followed thread not in the list (served followed: true): N replies, one list reload, no summary read; the thread appears", async () => {
  reset({ summaries: { "parent-1": served(1, true) } });
  followedServed = [followedEntry(1)];
  try {
    for (let i = 0; i < 5; i += 1) threadUpdated(1);
    await settle();
    assert.deepEqual(summaryReads, []);
    assert.equal(followedReads.length, 1);
    assert.equal(followedReads[0]?.["X-Raft-Fetch-Coalesced"], "5");
    assert.deepEqual(followedIds(), ["thread-1"]);
  } finally { restore(); }
});

test("my own reply into a followed, read thread: the unread-only list cannot gain it, nothing is read", async () => {
  reset({ summaries: { "parent-1": served(1, true) } });
  try {
    for (let i = 0; i < 3; i += 1) threadUpdated(1, { senderId: ME });
    await settle();
    assert.deepEqual(summaryReads, []);
    assert.deepEqual(followedReads, []);
  } finally { restore(); }
});

test("an older server (summaries without followed) and a failed summary read fall back to one list reload", async () => {
  for (const answer of [{ "parent-1": served(1, undefined) }, "fail" as const]) {
    reset();
    summaryAnswer = answer;
    followedServed = [followedEntry(1)];
    try {
      threadUpdated(1);
      await settle();
      assert.equal(summaryReads.length, 1);
      assert.equal(followedReads.length, 1);
      assert.deepEqual(followedIds(), ["thread-1"]);
    } finally { restore(); }
  }
});

test("known not followed, a reply that mentions me: the list reloads (the mention may follow me)", async () => {
  reset({ summaries: { "parent-1": served(1, false) } });
  try {
    threadUpdated(1, { mentions: [{ type: "user", id: ME, name: "me" }] as Message["mentions"] });
    await settle();
    assert.deepEqual(summaryReads, []);
    assert.equal(followedReads.length, 1);
  } finally { restore(); }
});

test("known not followed, the parent loaded and not mine: nothing is read", async () => {
  reset({ summaries: { "parent-1": served(1, false) } });
  loadParent(1);
  try {
    threadUpdated(1);
    await settle();
    assert.deepEqual(summaryReads, []);
    assert.deepEqual(followedReads, []);
  } finally { restore(); }
});

test("a follow made on any device forgets the answers: the next reply asks again", async () => {
  reset();
  summaryAnswer = { "parent-1": served(1, false) };
  try {
    threadUpdated(1);
    await settle();
    followedElsewhere(1);
    await settle();
    assert.equal(followedReads.length, 1, "the frame's own list reload");
    summaryAnswer = { "parent-1": served(1, true) };
    followedServed = [followedEntry(1)];
    threadUpdated(1);
    await settle();
    assert.equal(summaryReads.length, 2);
    assert.equal(followedReads.length, 2);
    assert.deepEqual(followedIds(), ["thread-1"]);
  } finally { restore(); }
});

test("parent loaded, known not followed: my own reply follows me, so another's reply then reaches the list", async () => {
  reset({ summaries: { "parent-1": served(1, false) } });
  loadParent(1);
  try {
    threadUpdated(1, { senderId: ME });
    await settle();
    assert.deepEqual(followedReads, [], "my own reply is not unread");
    assert.equal(useThreadStore.getState().summaries["parent-1"]?.followed, true, "the server follows the replier");
    followedServed = [followedEntry(1)];
    threadUpdated(1);
    await settle();
    assert.deepEqual(summaryReads, []);
    assert.equal(followedReads.length, 1);
    assert.deepEqual(followedIds(), ["thread-1"]);
  } finally { restore(); }
});

test("parent loaded, known not followed: followed on another device, another's reply then reaches the list", async () => {
  reset({ summaries: { "parent-1": served(1, false) } });
  loadParent(1);
  try {
    threadUpdated(1);
    await settle();
    assert.deepEqual(followedReads, [], "not followed yet: skipped");
    followedElsewhere(1);
    await settle();
    assert.equal(followedReads.length, 1, "the frame's own list reload (the thread is read: not in it)");
    assert.equal(useThreadStore.getState().summaries["parent-1"]?.followed, undefined, "the served not-followed is forgotten");
    summaryAnswer = { "parent-1": served(1, true) };
    followedServed = [followedEntry(1)];
    threadUpdated(1);
    await settle();
    assert.equal(summaryReads.length, 1, "asked, not judged from the stale answer");
    assert.equal(followedReads.length, 2);
    assert.deepEqual(followedIds(), ["thread-1"]);
  } finally { restore(); }
});

test("parent loaded, known not followed: after a reply that mentions me, a later reply reaches the list", async () => {
  reset({ summaries: { "parent-1": served(1, false) } });
  loadParent(1);
  try {
    threadUpdated(1, { mentions: [{ type: "user", id: ME, name: "me" }] as Message["mentions"] });
    await settle();
    assert.equal(followedReads.length, 1, "the mention reloads (it may follow me); read since, so not listed");
    summaryAnswer = { "parent-1": served(1, true) };
    followedServed = [followedEntry(1)];
    threadUpdated(1);
    await settle();
    assert.equal(summaryReads.length, 1);
    assert.equal(followedReads.length, 2);
    assert.deepEqual(followedIds(), ["thread-1"]);
  } finally { restore(); }
});

test("a burst over many channels: more than 5 in one window reload the list once; up to 5 read at most 2 at a time", async () => {
  const channels = (count: number) => Array.from({ length: count }, (_, i) => `channel-burst-${i}`);
  reset();
  try {
    channels(8).forEach((channelId, i) => threadUpdated(i + 1, {}, channelId));
    await settle();
    assert.deepEqual(summaryReads, [], "no read per channel");
    assert.equal(followedReads.length, 1, "one coalesced list reload");
  } finally { restore(); }

  reset();
  summaryAnswer = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`parent-${n}`, served(n, false)]));
  let open!: () => void;
  summaryGate = new Promise<void>((resolve) => { open = resolve; });
  try {
    channels(5).forEach((channelId, i) => threadUpdated(i + 1, {}, channelId));
    await settle();
    assert.equal(summaryReads.length, 2, "2 channel reads at once");
    threadUpdated(1, {}, "channel-burst-0");
    await settle();
    assert.equal(summaryReads.length, 2, "a thread in flight is not asked again");
    open();
    await settle();
    assert.equal(summaryReads.length, 5, "the rest, after");
    assert.equal(summaryInFlightMax, 2);
    assert.deepEqual(followedReads, [], "none followed");
  } finally { restore(); }
});

test("more thread ids than the route takes go in chunks of 500", async () => {
  reset();
  const count = FOLLOWED_SUMMARY_ASK_IDS_MAX + 1;
  summaryAnswer = Object.fromEntries(Array.from({ length: count }, (_, i) => [`parent-${i + 1}`, served(i + 1, false)]));
  try {
    for (let n = 1; n <= count; n += 1) threadUpdated(n);
    await settle();
    assert.deepEqual(summaryReads.map((read) => read.ids.split(",").length), [500, 1]);
    assert.deepEqual(followedReads, []);
  } finally { restore(); }
});

test("task conversation: my own reply into one the list does not hold reloads nothing; another's still does", async () => {
  const { applyTaskConversationReply } = await import("../src/store/socketBridge");
  reset();
  followedServed = [];
  const taskReply = (senderId: string) => ({
    id: `m-${senderId}`, channelId: "task-conv-1", seq: 1, content: "x", senderType: "user", senderId, senderName: "b",
    createdAt: "2026-12-14T09:15:00.000Z", conversationContext: { channelType: "task" },
  }) as never;
  try {
    applyTaskConversationReply(taskReply(ME));
    await settle();
    assert.deepEqual(followedReads, []);
    applyTaskConversationReply(taskReply("user-3"));
    await settle();
    assert.equal(followedReads.length, 1);
  } finally { restore(); }
});

test("drops off the followed list after being marked read: the next reply reloads directly without asking, until unfollowed or prefs change", async () => {
  reset();
  try {
    // Boot loads the unread followed thread; parent channel is never opened (no summaries entry).
    followedServed = [followedEntry(1)];
    await useThreadStore.getState().loadFollowedThreads("initial");
    assert.deepEqual(followedIds(), ["thread-1"]);
    followedReads = [];

    // Marked all read: the unread-only followed list reloads as empty.
    followedServed = [];
    await useThreadStore.getState().loadFollowedThreads("manual");
    assert.deepEqual(followedIds(), []);
    assert.equal(useThreadStore.getState().summaries["parent-1"], undefined);
    followedReads = [];

    // Next reply from another user: known followed, so 0 summary asks and 1 direct 1.5s list reload (<5s).
    followedServed = [followedEntry(1)];
    threadUpdated(1);
    await vi.advanceTimersByTimeAsync(1_500);
    assert.deepEqual(summaryReads, [], "does not ask for the summary when it was already on the followed list");
    assert.equal(followedReads.length, 1, "reloads the followed list directly in one 1.5s window");
    assert.deepEqual(followedIds(), ["thread-1"]);

    // Marked read again, then notification_prefs:updated invalidates the remembered follow -> next reply asks.
    followedServed = [];
    await useThreadStore.getState().loadFollowedThreads("manual");
    followedReads = [];
    followedElsewhere(1);
    await vi.advanceTimersByTimeAsync(0);
    followedReads = [];
    summaryAnswer = { "parent-1": served(1, true) };
    followedServed = [followedEntry(1)];
    threadUpdated(1);
    await vi.advanceTimersByTimeAsync(FOLLOWED_SUMMARY_ASK_DELAY_MAX_MS);
    assert.equal(summaryReads.length, 1, "after noteThreadFollowChanged, asks the summary");
    assert.equal(followedReads.length, 1, "reloads immediately once the summary confirms followed");
    assert.deepEqual(followedIds(), ["thread-1"]);

    // Marked read again, then locally unfollowed while off the unread list (and with no summary) -> next reply does nothing.
    followedServed = [];
    await useThreadStore.getState().loadFollowedThreads("manual");
    useThreadStore.setState({ summaries: {} } as never);
    await useThreadStore.getState().unfollowThread("thread-1");
    summaryReads = [];
    followedReads = [];
    threadUpdated(1);
    await settle();
    assert.deepEqual(summaryReads, [], "unfollowed locally: no summary ask");
    assert.deepEqual(followedReads, [], "unfollowed locally: no list reload");
  } finally { restore(); }
});

test("when the summary request confirms a full refresh is needed, it reloads immediately without stacking another 1.5s wait", async () => {
  reset();
  summaryAnswer = { "parent-1": served(1, true) };
  followedServed = [followedEntry(1)];
  try {
    threadUpdated(1);
    // Advance only the summary ask batch window (<= 4,000 ms), NOT another 1,500 ms on top.
    await vi.advanceTimersByTimeAsync(FOLLOWED_SUMMARY_ASK_DELAY_MAX_MS);
    assert.equal(summaryReads.length, 1);
    assert.equal(followedReads.length, 1, "reloads right after the summary response without a second 1.5s timer");
    assert.deepEqual(followedIds(), ["thread-1"]);
  } finally { restore(); }
});
