import assert from "node:assert/strict";
import { MemoryTraceSink } from "@botiverse/raft-shared";
import api from "../src/api/client";
import {
  GAP_MS,
  IDLE_DELAY_MS,
  MAX_PER_SERVER_PER_SESSION,
  __resetIdleUnreadPrefetchForTest,
  idlePrefetchCandidates,
  pauseIdleUnreadPrefetch,
  startIdleUnreadPrefetch,
} from "../src/navigation/idleUnreadPrefetch";
import type { IdlePrefetchEnv } from "../src/navigation/idleUnreadPrefetch";
import { prefetchConversationForPath, prefetchConversationOnIntent } from "../src/navigation/conversationPrefetch";
import { __resetViewSwitchForTest, beginViewSwitch, conversationView, reportViewList } from "../src/observability/viewSwitchSpan";
import { latestPagePath } from "../src/store/channelPageQuery";
import { useChannelStore } from "../src/store/channelStore";
import { __setHeldReadClockForTest } from "../src/store/heldRead";
import { IDLE_PREFETCH_TTL_MS, __resetIdlePrefetchedPagesForTest, isIdlePrefetchedPage, sweepIdlePrefetchedPages } from "../src/store/idlePrefetchedPages";
import { __resetMessagePagePrefetchForTest } from "../src/store/messagePagePrefetch";
import { __resetMessageHistoryRequestsForTests, useMessageStore } from "../src/store/messageStore";
import { IDLE_UNREAD_PREFETCH_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import { consumeReadStateSnapshotRows, resetReadStateSyncForTests } from "../src/store/readStateSync";
import { applyIdlePrefetchedLatestPage } from "../src/store/idlePrefetchedPageApply";
import { captureReceiverPrivateIngressContext } from "../src/store/receiverPrivateIngress";

// Idle prefetch of unread conversations (navigation/idleUnreadPrefetch.ts):
// after an idle stretch, the latest page of a few unread conversations is
// read through the held slot and kept as their fetched page, so their open
// is a re-visit that still sends its own refresh read.

const originalGet = api.get;
const originalPost = api.post;
let gets: string[] = [];
let getHeaders: Array<Record<string, string> | undefined> = [];
let posts: string[] = [];
let pending: Array<{ url: string; resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
let now = 1_000_000;
let timers: Array<{ at: number; callback: () => void; cancelled: boolean; ttl?: boolean }> = [];
let visible = true;
let focused = true;
let online = true;
let saveData = false;
let phoneOrTouch = false;
let onInput: (() => void) | null = null;
let onChange: (() => void) | null = null;
const sink = new MemoryTraceSink();

const env: IdlePrefetchEnv = {
  now: () => now,
  setTimer(callback, ms) {
    const timer = { at: now + ms, callback, cancelled: false };
    timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  },
  // The browser is idle at once.
  whenIdle: (callback) => callback(),
  visible: () => visible,
  focused: () => focused,
  online: () => online,
  saveData: () => saveData,
  phoneOrTouch: () => phoneOrTouch,
  listen(input, change) {
    onInput = input;
    onChange = change;
    return () => {
      onInput = null;
      onChange = null;
    };
  },
};

/** Move the clock and run the timers that are due. */
function advance(ms: number): void {
  const until = now + ms;
  for (;;) {
    const due = timers.filter((timer) => !timer.cancelled && timer.at <= until).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    now = due.at;
    due.cancelled = true;
    due.callback();
  }
  now = until;
  timers = timers.filter((timer) => !timer.cancelled);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

function page(channelId: string, seqs: number[]): { data: unknown } {
  return { data: { messages: seqs.map((seq) => ({ id: `${channelId}-m${seq}`, channelId, seq, content: `m${seq}`, senderType: "user", senderId: "u2", createdAt: "2026-11-01T00:00:00Z" })) } };
}

/** Answer the oldest pending read. */
async function answer(value?: unknown): Promise<void> {
  const next = pending.shift();
  assert.ok(next, "a read is pending");
  const id = /channel\/([^?]+)/.exec(next.url)?.[1] ?? "x";
  next.resolve(value ?? page(id, [10, 11]));
  await flush();
}

async function fail(status: number): Promise<void> {
  const next = pending.shift();
  assert.ok(next, "a read is pending");
  next.reject({ response: { status } });
  await flush();
}

function channel(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name: id, type: "channel", joined: true, ...extra };
}

beforeEach(() => {
  gets = [];
  getHeaders = [];
  posts = [];
  pending = [];
  now = 1_000_000;
  timers = [];
  visible = true;
  focused = true;
  online = true;
  saveData = false;
  phoneOrTouch = false;
  sink.clear();
  resetReadStateSyncForTests();
  __setHeldReadClockForTest(() => now);
  __resetMessagePagePrefetchForTest();
  __resetMessageHistoryRequestsForTests();
  __resetIdlePrefetchedPagesForTest(() => now, (callback, ms) => {
    const timer = { at: now + ms, callback, cancelled: false, ttl: true };
    timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  });
  __resetIdleUnreadPrefetchForTest({ env, sink });
  resetServerFeatureFlagsForTests();
  api.get = ((url: string, config?: { headers?: Record<string, string> }) => {
    gets.push(url);
    getHeaders.push(config?.headers);
    return new Promise((resolve, reject) => pending.push({ url, resolve, reject }));
  }) as typeof api.get;
  api.post = ((url: string) => {
    posts.push(url);
    return Promise.resolve({ data: {} });
  }) as typeof api.post;
  useServerStore.setState({ current: { id: "s1", plan: "pro" }, serverEpoch: 1, sidebarOrder: { hiddenDmIds: ["d2"] } } as never);
  setServerFeatureFlagForTests("s1", IDLE_UNREAD_PREFETCH_FLAG_KEY, true);
  useChannelStore.setState({
    channels: [channel("c0"), channel("c1"), channel("c2"), channel("c3")],
    dmChannels: [{ id: "d1", name: "d1", type: "dm" }],
    loungeChannels: [],
    channelActivity: { c1: "2026-11-20T00:00:05Z", c2: "2026-11-20T00:00:01Z", c3: "2026-11-20T00:00:09Z", d1: "2026-11-20T00:00:02Z" },
  } as never);
  useMessageStore.setState({
    currentUserId: "u1",
    currentChannelId: "c0",
    loading: false,
    messages: [],
    syncHorizon: "h1",
    historyFetchedChannels: { c0: true },
    channelMessages: {},
    channelWindowMeta: {},
    unreadCounts: { c1: 2, c2: 1, c3: 4, d1: 1 },
    mentionFlags: { c2: true },
    newFlags: {},
    transientFocusRequest: null,
  } as never);
});

afterEach(() => {
  __resetIdleUnreadPrefetchForTest();
  __resetIdlePrefetchedPagesForTest();
  api.get = originalGet;
  api.post = originalPost;
  __setHeldReadClockForTest();
  __resetMessagePagePrefetchForTest();
  resetServerFeatureFlagsForTests();
});

test("order: mentions and DMs first, then latest activity; muted, archived, fetched, read, hidden, unjoined and Lounges are left out", () => {
  useChannelStore.setState({
    channels: [
      channel("c0"), channel("c1"), channel("c2"), channel("c3"),
      channel("muted", { activityMuted: true }), channel("silent", { notificationLevel: "none" }),
      channel("archived", { archivedAt: "2026-11-01T00:00:00Z" }), channel("fetched"), channel("read"),
      channel("unjoined", { joined: false }), channel("lounge", { loungeAgentId: "a1" }), channel("other", { serverId: "s2" }),
    ],
    dmChannels: [{ id: "d1", name: "d1", type: "dm" }, { id: "d2", name: "d2", type: "dm" }],
  } as never);
  useMessageStore.setState({
    historyFetchedChannels: { c0: true, fetched: true },
    unreadCounts: { c0: 3, c1: 2, c2: 1, c3: 4, d1: 1, d2: 5, muted: 1, silent: 1, archived: 1, fetched: 1, unjoined: 1, lounge: 1, other: 1 },
  } as never);
  // c2 (a mention) and d1 (a DM) first, newest first; then c3 and c1 by activity. c0 is on screen.
  assert.deepEqual(idlePrefetchCandidates(), ["d1", "c2", "c3", "c1"]);
});

test("flag off: nothing is read", async () => {
  setServerFeatureFlagForTests("s1", IDLE_UNREAD_PREFETCH_FLAG_KEY, false);
  startIdleUnreadPrefetch();
  advance(60_000);
  await flush();
  assert.deepEqual(gets, []);
});

test("a plan not known to keep all history (its read could record paywall_hit): nothing is read", () => {
  useServerStore.setState({ current: { id: "s1", plan: "unknown" } } as never);
  startIdleUnreadPrefetch();
  advance(60_000);
  assert.deepEqual(gets, []);
});

test("reads after the idle delay, one at a time, the gap apart, with the click's own request", async () => {
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS - 1);
  assert.deepEqual(gets, []);
  advance(1);
  assert.deepEqual(gets, [latestPagePath("d1")]);
  advance(10_000);
  assert.equal(gets.length, 1, "one at a time");
  await answer();
  advance(GAP_MS - 1);
  assert.equal(gets.length, 1);
  advance(1);
  assert.deepEqual(gets, [latestPagePath("d1"), latestPagePath("c2")]);
});

test("not before the current conversation shows its messages", () => {
  useMessageStore.setState({ loading: true } as never);
  startIdleUnreadPrefetch();
  advance(10_000);
  assert.deepEqual(gets, []);
  useMessageStore.setState({ loading: false } as never);
  advance(IDLE_DELAY_MS);
  assert.equal(gets.length, 1);
});

test("hidden, unfocused, offline or Save-Data: nothing; coming back resumes", () => {
  startIdleUnreadPrefetch();
  visible = false;
  onChange?.();
  advance(10_000);
  focused = false;
  visible = true;
  onChange?.();
  advance(10_000);
  focused = true;
  online = false;
  onChange?.();
  advance(10_000);
  online = true;
  saveData = true;
  onChange?.();
  advance(10_000);
  assert.deepEqual(gets, []);
  saveData = false;
  onChange?.();
  advance(IDLE_DELAY_MS);
  assert.equal(gets.length, 1);
});

test("a navigation or any input pauses it until the next idle stretch", () => {
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS - 500);
  prefetchConversationForPath("/s/acme/channel/c0", "/s/acme/channel/c0"); // a navigation (to the one on screen: no read of its own)
  advance(IDLE_DELAY_MS - 1);
  assert.deepEqual(gets, []);
  onInput?.();
  advance(IDLE_DELAY_MS - 1);
  assert.deepEqual(gets, []);
  pauseIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS - 1);
  assert.deepEqual(gets, []);
  advance(1);
  assert.equal(gets.length, 1);
});

test(`at most ${MAX_PER_SERVER_PER_SESSION} per server per session, none tried twice; another server has its own`, async () => {
  const ids = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"];
  useChannelStore.setState({ channels: [channel("c0"), ...ids.map((id) => channel(id))], dmChannels: [] } as never);
  useMessageStore.setState({ unreadCounts: Object.fromEntries(ids.map((id) => [id, 1])) } as never);
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  // The first fails (not a backoff status): tried, so not read again, and it counts.
  await fail(404);
  for (let i = 0; i < 10; i += 1) {
    advance(GAP_MS);
    if (pending.length > 0) await answer();
  }
  assert.equal(gets.length, MAX_PER_SERVER_PER_SESSION);
  assert.equal(new Set(gets).size, gets.length, "no conversation read twice");

  // Server s2: its own five.
  setServerFeatureFlagForTests("s2", IDLE_UNREAD_PREFETCH_FLAG_KEY, true);
  useServerStore.setState({ current: { id: "s2", plan: "pro" }, serverEpoch: 2 } as never);
  useChannelStore.setState({ channels: [channel("c0"), ...ids.map((id) => channel(`b${id}`))] } as never);
  useMessageStore.setState({ historyFetchedChannels: { c0: true }, unreadCounts: Object.fromEntries(ids.map((id) => [`b${id}`, 1])) } as never);
  for (let i = 0; i < 12; i += 1) {
    advance(IDLE_DELAY_MS);
    if (pending.length > 0) await answer();
  }
  assert.equal(gets.length, 2 * MAX_PER_SERVER_PER_SESSION);
});

for (const status of [429, 500, 503]) {
  test(`a ${status} stops it for the session`, async () => {
    startIdleUnreadPrefetch();
    advance(IDLE_DELAY_MS);
    await fail(status);
    advance(60_000);
    pauseIdleUnreadPrefetch();
    advance(60_000);
    assert.equal(gets.length, 1);
    const span = sink.getAllSpans().find((row) => row.name === "web.prefetch.idle");
    assert.equal(span?.attrs?.outcome, "backoff");
  });
}

test("a hover's read in flight is not replaced: the prefetch waits a gap", async () => {
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS - 10);
  prefetchConversationOnIntent("channel", "c3", "/s/acme/channel/c0");
  assert.deepEqual(gets, [latestPagePath("c3")]);
  advance(IDLE_DELAY_MS + 5_000);
  assert.equal(gets.length, 1, "nothing while the hover's read is in flight");
  await answer();
  advance(IDLE_DELAY_MS);
  assert.equal(gets.length, 2);
});

test("a click while the prefetch's read is in flight joins it instead of reading again", () => {
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  assert.deepEqual(gets, [latestPagePath("d1")]);
  prefetchConversationForPath("/s/acme/dm/d1", "/s/acme/channel/c0");
  assert.equal(gets.length, 1);
});

test("the kept page marks nothing read, changes no unread count and sends nothing else", async () => {
  const unreadBefore = { ...useMessageStore.getState().unreadCounts };
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  await answer();
  const state = useMessageStore.getState();
  assert.equal(state.historyFetchedChannels.d1, true);
  assert.deepEqual(state.channelMessages.d1?.map((message) => message.seq), [10, 11]);
  assert.deepEqual(state.unreadCounts, unreadBefore);
  assert.equal(state.currentChannelId, "c0");
  assert.deepEqual(posts, []);
  assert.ok(isIdlePrefetchedPage("d1"));
  const span = sink.getAllSpans().find((row) => row.name === "web.prefetch.idle");
  assert.equal(span?.attrs?.outcome, "kept");
});

test("opening a kept conversation shows it as its cached page and still sends its refresh read, whose answer wins", async () => {
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  await answer();
  __resetIdleUnreadPrefetchForTest({ env, sink }); // no more prefetches in this test
  const frames: Array<() => void> = [];
  __resetViewSwitchForTest({ sink, clock: () => now, raf: (callback) => { frames.push(callback); return () => {}; }, setTimer: () => () => {} });
  beginViewSwitch({ target: "dm", view: conversationView("d1"), matches: ["d1"] });
  now += 30_000;
  const before = gets.length;
  const load = useMessageStore.getState().loadMessages("d1");
  // The cached page is on screen at once.
  assert.deepEqual(useMessageStore.getState().messages.map((message) => message.seq), [10, 11]);
  assert.equal(gets.length, before + 1, "the refresh read went out");
  assert.equal(gets.at(-1), latestPagePath("d1"));
  reportViewList(conversationView("d1"), "data");
  frames.forEach((frame) => frame());
  await answer(page("d1", [11, 12]));
  await load;
  assert.deepEqual(useMessageStore.getState().channelMessages.d1?.map((message) => message.seq), [11, 12], "the refresh's answer replaced it");
  assert.equal(isIdlePrefetchedPage("d1"), false, "an ordinary visited page from now on");
  const span = sink.getAllSpans().find((row) => row.name === "web.view.switch");
  assert.equal(span?.attrs?.prefetch, "idle");
  assert.equal(span?.attrs?.prefetch_age_ms, 30_000);
});

test("a link to a message in a kept page reads (a cache hit there would read nothing)", async () => {
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  await answer();
  __resetIdleUnreadPrefetchForTest({ env, sink });
  const before = gets.length;
  void useMessageStore.getState().loadMessageContext("d1", "d1-m10");
  assert.equal(gets.length, before + 1);
  assert.match(gets.at(-1)!, /\/messages\/context\/d1-m10/);
});

test(`a page not opened within ${IDLE_PREFETCH_TTL_MS} ms is dropped: its open is a first visit`, async () => {
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  await answer();
  __resetIdleUnreadPrefetchForTest({ env, sink });
  // A live message arrives after the page: it stays.
  useMessageStore.setState((state) => ({ channelMessages: { ...state.channelMessages, d1: [...state.channelMessages.d1!, ...(page("d1", [20]).data as { messages: never[] }).messages] } }));
  now += IDLE_PREFETCH_TTL_MS - 1;
  sweepIdlePrefetchedPages();
  assert.equal(useMessageStore.getState().historyFetchedChannels.d1, true, "still fresh");
  now += 1;
  sweepIdlePrefetchedPages();
  const state = useMessageStore.getState();
  assert.equal(state.historyFetchedChannels.d1, undefined);
  assert.deepEqual(state.channelMessages.d1?.map((message) => message.seq), [20], "only the live row stays");
  assert.equal(isIdlePrefetchedPage("d1"), false);
});

test("a stale page is dropped at the open too, before the loader looks at it", async () => {
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  await answer();
  __resetIdleUnreadPrefetchForTest({ env, sink });
  now += IDLE_PREFETCH_TTL_MS;
  void useMessageStore.getState().loadMessages("d1");
  const state = useMessageStore.getState();
  assert.equal(state.loading, true, "a first visit: the skeleton, not the dropped page");
  assert.deepEqual(state.messages, []);
});

test("phone layout or a coarse primary pointer: nothing is read", () => {
  phoneOrTouch = true;
  startIdleUnreadPrefetch();
  advance(60_000);
  assert.deepEqual(gets, []);
});

test("the time-to-live timer drops a page nobody opened", async () => {
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  await answer();
  __resetIdleUnreadPrefetchForTest({ env, sink });
  assert.equal(useMessageStore.getState().historyFetchedChannels.d1, true);
  advance(IDLE_PREFETCH_TTL_MS - 1);
  assert.equal(useMessageStore.getState().historyFetchedChannels.d1, true);
  advance(1);
  assert.equal(useMessageStore.getState().historyFetchedChannels.d1, undefined, "dropped by the timer, no sweep call");
  assert.equal(useMessageStore.getState().channelMessages.d1, undefined);
});

test("a stop (sign-out) or another person signing in starts a new session: budget and backoff are not inherited", async () => {
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  await fail(503);
  advance(60_000);
  assert.equal(gets.length, 1, "backed off");
  // Another person, same tab.
  useMessageStore.setState({ currentUserId: "u2" } as never);
  pauseIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  assert.equal(gets.length, 2, "the new person's session reads");
  await fail(429);
  __resetIdleUnreadPrefetchForTest({ env, sink }); // a stop
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  assert.equal(gets.length, 3, "after a stop and a start, no backoff");
});

test("a click joining the prefetch's read in flight: outcome joined, and the switch has its lead, not an age", async () => {
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  const frames: Array<() => void> = [];
  __resetViewSwitchForTest({ sink, clock: () => now, raf: (callback) => { frames.push(callback); return () => {}; }, setTimer: () => () => {} });
  now += 200;
  beginViewSwitch({ target: "dm", view: conversationView("d1"), matches: ["d1"] });
  prefetchConversationForPath("/s/acme/dm/d1", "/s/acme/channel/c0");
  const load = useMessageStore.getState().loadMessages("d1");
  assert.equal(gets.length, 1, "joined, not read again");
  await answer();
  await load;
  reportViewList(conversationView("d1"), "data");
  frames.forEach((frame) => frame());
  const idle = sink.getAllSpans().find((row) => row.name === "web.prefetch.idle");
  assert.equal(idle?.attrs?.outcome, "joined");
  const view = sink.getAllSpans().find((row) => row.name === "web.view.switch");
  assert.equal(view?.attrs?.prefetch, "idle");
  assert.equal(view?.attrs?.prefetch_lead_ms, 200);
  assert.equal(view?.attrs?.prefetch_age_ms, undefined);
});

test("nothing left to read: no rescans on unrelated store changes, until unread counts change", async () => {
  useMessageStore.setState({ unreadCounts: { c1: 1 } } as never);
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  await answer();
  advance(GAP_MS);
  assert.equal(gets.length, 1);
  const armed = () => timers.filter((timer) => !timer.cancelled && !timer.ttl).length;
  assert.equal(armed(), 0, "exhausted: nothing armed");
  useMessageStore.setState({ lastSeq: 99 } as never);
  useMessageStore.setState({ lastSeq: 100 } as never);
  assert.equal(armed(), 0, "an unrelated change arms nothing");
  useMessageStore.setState({ unreadCounts: { c1: 1, c3: 2 } } as never);
  assert.equal(armed(), 1, "a new unread conversation arms it");
  advance(IDLE_DELAY_MS);
  assert.equal(gets.at(-1), latestPagePath("c3"));
});

describe("a kept page unopened does not stand for the read position in the unread recount", () => {
  const mk = (seq: number, senderId = "u2") => ({ id: `m${seq}`, channelId: "c1", seq, content: `m${seq}`, senderType: "user", senderId, createdAt: "2026-11-01T00:00:00Z" });
  function keep(): void {
    // The server: read through seq 9, 3 unread, a mention (in a thread, a group mention: the client's rule is narrower).
    consumeReadStateSnapshotRows("s1", [{ scopeId: "c1", readState: { kind: "present", readStateVersion: 1, maxReadSeq: "9", latestActivity: { messageId: "m12", seq: 12 } } as never }]);
    useMessageStore.setState({ unreadCounts: { c1: 3 }, mentionFlags: { c1: true } } as never);
    const rows = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((seq) => mk(seq)).concat([mk(11, "u1"), mk(12)]);
    assert.equal(applyIdlePrefetchedLatestPage("c1", { messages: rows }, { ingressContext: captureReceiverPrivateIngressContext("u1"), seqAtSend: 0 }), true);
  }

  test("a live message: unread +1, mention kept", () => {
    keep();
    useMessageStore.getState().addMessage(mk(13) as never, "channel-room");
    assert.equal(useMessageStore.getState().unreadCounts.c1, 4);
    assert.equal(useMessageStore.getState().mentionFlags.c1, true);
  });

  test("an edit or a deletion: unread and mention unchanged", () => {
    keep();
    useMessageStore.getState().updateMessage({ id: "m12", channelId: "c1", content: "edited" });
    useMessageStore.getState().updateMessage({ id: "m10", channelId: "c1", deletedAt: "2026-11-02T00:00:00Z" } as never);
    assert.equal(useMessageStore.getState().unreadCounts.c1, 3);
    assert.equal(useMessageStore.getState().mentionFlags.c1, true);
  });

  test("a projection asked for directly (a read-state update) leaves them too", () => {
    keep();
    const projection = useMessageStore.getState().applyReadStateProjection("c1");
    assert.equal(projection.complete, false);
    assert.equal(useMessageStore.getState().unreadCounts.c1, 3);
    assert.equal(useMessageStore.getState().mentionFlags.c1, true);
  });
});

test("the prefetch says so (X-Raft-Prefetch: idle, no paywall_hit); a click's own read does not", () => {
  startIdleUnreadPrefetch();
  advance(IDLE_DELAY_MS);
  assert.deepEqual(getHeaders, [{ "X-Raft-Prefetch": "idle" }]);
  prefetchConversationForPath("/s/acme/channel/c3", "/s/acme/channel/c0");
  assert.equal(gets.at(-1), latestPagePath("c3"));
  assert.equal(getHeaders.at(-1), undefined);
});
