/**
 * #raft-architecture:#67 (AndyLok 52ce431e, a1856643, d04c176b): replay of the
 * two Desktop 1.64.0 cases. A joint channel row the live message raised
 * (in_place_patch 0->1) is cleared by the list re-read (background_reread
 * 1->0, latestActivitySeq unchanged) and raised again by a re-count from the
 * loaded messages with no new message (local_projection 0->1).
 *
 * The #67 cause (confirmed, the live_gap path; fixed by #19026, Tenny
 * 438c6ffb, a431921d): the live message jumps the seq (seqs are server-wide),
 * so the open window owes a hole (hasGap); the projection made then is
 * incomplete and is not stored, so the stored one is still from before the
 * live message. A list answer then lowers the kept row through that stale
 * stored projection (applyKnownReadStateProjectionsToItems), and when the
 * live_gap sync completes, the re-count raises it again. Pinned below: the
 * "list then sync" / "sync then list" tests and the live_gap tests (no clear
 * since #19026).
 *
 * A separate behaviour, pinned here, that was NOT the #67 cause (the older
 * hypothesis): an answer CARRYING the live message by id (the keep ends,
 * jointAnswerCaughtUp) with unread 0 while its own read cursor is below the
 * message clears the row, and the unread-count read in flight across it
 * (messageStore loadUnreadCounts: the ledger changed during its request)
 * re-counts the loaded messages under that cursor: unread again. An answer
 * WITHOUT the live message (the MV a moment behind), at the same seq, unread
 * 0, does not clear it: the joint keep holds the count.
 */
import assert from "node:assert/strict";
import type { InboxItem } from "../src/store/inboxStore";
import type { Message } from "../src/store/messageStore";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true });

const { useInboxStore, requestInboxBackgroundRefresh, cancelInboxBackgroundRefresh } = await import("../src/store/inboxStore");
const { resetInPlaceDriftForTests } = await import("../src/store/inboxInPlaceUnread");
const { resetInboxRowPositionForTests } = await import("../src/store/inboxRowPosition");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { buildMainLayoutSocketBindings } = await import("../src/store/socketBridge");
const { resetServerFeatureFlagsForTests } = await import("../src/store/serverFeatureFlags");
const { __setActivityUnreadEmitterForTest } = await import("../src/utils/activityUnreadTrace");
const { __setStateTransitionEmitterForTest } = await import("../src/utils/stateTransitionTrace");
const { default: api } = await import("../src/api/client");

const SERVER = "server-67";
const ME = "user-me";
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

const at = (second: number) => `2026-12-10T08:06:${String(second).padStart(2, "0")}.000Z`;
/** A time: a second of the test minute, or an ISO time as given. */
type When = number | string | null;
const timeOf = (when: When) => (typeof when === "number" ? at(when) : when);

/** Joint channel J as served: its newest message `messageId` at display seq `seq`, `unread` unread. */
function jointRow(seq: string, messageId: string, second: When, unread: number): ChannelItem {
  return {
    kind: "channel", channelId: "channel-j", channelName: "shared", channelType: "joint",
    lastMessageId: messageId, latestActivitySeq: seq, lastMessageAt: timeOf(second), lastMessagePreview: messageId,
    lastMessageSenderType: "user", lastMessageSenderId: "user-2", lastMessageSenderName: "alice", senderAvatarUrl: null,
    unreadCount: unread, hasMention: false, firstUnreadMessageId: null, firstMentionMessageId: null,
    readStateLatestActivitySeq: null, doneFrontierSeq: seq,
  } as ChannelItem;
}


let served: InboxItem[] = [];
let reads: Array<{ ids: string | null; trigger: unknown; refused: unknown }> = [];
let flips: Array<{ source: unknown; direction: unknown }> = [];
let transitions: Array<{ key: { event: string }; meta: { outcomeDetail: string } }> = [];
/** The `lowered_by_projection_covered_seq` of each clear's activity:unread_flip. */
const clearCoveredSeqs = () => transitions
  .filter((t) => t.key.event === "activity:unread_flip" && t.meta.outcomeDetail.includes("direction=to_read"))
  .map((t) => /;lowered_by_projection_covered_seq=([^;]*)/.exec(t.meta.outcomeDetail)?.[1] ?? "absent");

function reset(items: InboxItem[]) {
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetInPlaceDriftForTests();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never, serverEpoch: 1 } as never);
  // Another channel is open, so a live message counts unread.
  useMessageStore.setState({ currentUserId: ME, currentChannelId: "channel-open", unreadCounts: {} });
  useInboxStore.setState({
    items, groups: [{ channelId: "channel-j", channelName: "shared", count: 1, unreadCount: 0, lastActivityAt: at(5) } as never], filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: items.length,
    totalUnreadCount: 0, activeUnreadCount: 0, hasAcceptedWindow: true, savedWindow: false,
  });
  served = [];
  reads = [];
  flips = [];
  __setActivityUnreadEmitterForTest((_name, attrs) => { flips.push({ source: attrs.source, direction: attrs.direction }); });
  transitions = [];
  __setStateTransitionEmitterForTest(((_name: string, attrs: Record<string, unknown>) => transitions.push(attrs as never)) as never);
  api.post = (async () => ({ data: {}, headers: {} })) as typeof api.post;
  api.get = (async (url: string, config?: { params?: { ids?: string }; headers?: Record<string, string> }) => {
    if (url !== "/channels/inbox") return { data: {}, headers: {} };
    reads.push({ ids: config?.params?.ids ?? null, trigger: config?.headers?.["X-Raft-Fetch-Trigger"], refused: config?.headers?.["X-Raft-Fetch-Refused"] });
    return {
      headers: { "x-raft-inbox-backend": "rw_mv" },
      data: { items: served, totalCount: served.length, totalUnreadCount: 0, activeUnreadCount: 0, hasMore: false },
    };
  }) as typeof api.get;
  vi.useFakeTimers();
}

function restore() {
  api.get = originalGet;
  api.post = originalPost;
  vi.useRealTimers();
  __setActivityUnreadEmitterForTest(null);
  __setStateTransitionEmitterForTest(null);
  cancelInboxBackgroundRefresh();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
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

/** A message in joint channel J (or, with `thread`, a reply in its thread) at `seq`, created at `second` (null: no time). */
function liveMessage(seq: number, second: When, thread = false): Message {
  return {
    id: thread ? `reply-${seq}` : `message-${seq}`, channelId: thread ? "thread-j" : "channel-j", seq, content: `m${seq}`,
    senderType: "user", senderId: "user-3", senderName: "bob", createdAt: timeOf(second),
    conversationContext: thread ? { channelType: "thread", parentChannelType: "joint" } : { channelType: "joint" },
  } as unknown as Message;
}


const { getAcceptedReadState } = await import("../src/store/readStateSync");
const channelRow = () => useInboxStore.getState().items.find((item) => item.kind === "channel") as ChannelItem;
const flipTrail = () => flips.map((flip) => `${String(flip.source)}:${String(flip.direction)}`);

/** The answer's read cursor: present, through 700 (below the live message 701), at a newer version than the tab knew. */
const cursorBelowLive = { kind: "present", maxReadSeq: "700", readStateVersion: 2, markedUnread: false, latestActivity: null };

/** The live message 701, its list read answered with `answer`, an unread-count read in flight across that answer. */
async function liveThenAnswerWithUnreadCountsInFlight(answer: InboxItem) {
  useMessageStore.setState({ channelMessages: { "channel-j": [{ ...liveMessage(700, 5), id: "message-700" }] } } as never);
  served = [answer];
  const listGet = api.get;
  let release: () => void = () => {};
  api.get = (async (url: string, config?: never) => {
    if (url !== "/channels/unread") return listGet(url, config);
    await new Promise<void>((resolve) => { release = resolve; });
    return { data: { channels: {} }, headers: {} };
  }) as typeof api.get;
  const unreadCounts = useMessageStore.getState().loadUnreadCounts();
  await vi.advanceTimersByTimeAsync(1);
  socketHandler("message:new")(liveMessage(701, 6));
  await vi.advanceTimersByTimeAsync(10);
  const afterAnswer = { unread: channelRow().unreadCount, seq: channelRow().latestActivitySeq };
  release();
  await unreadCounts;
  return afterAnswer;
}

test("an answer without the live message, at the applied seq, unread 0, does not clear the joint row", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    const afterAnswer = await liveThenAnswerWithUnreadCountsInFlight({ ...jointRow("701", "message-700", 5, 0), readState: cursorBelowLive } as never);
    assert.deepEqual(afterAnswer, { unread: 1, seq: "701" }, "the keep holds the live count");
    assert.deepEqual(flipTrail(), ["in_place_patch:to_unread"]);
  } finally { restore(); }
});

test("not the #67 cause (the older hypothesis, pinned): an answer carrying the live message with unread 0 under a read below it clears the row; the in-flight unread-count read re-counts it unread", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    const afterAnswer = await liveThenAnswerWithUnreadCountsInFlight({ ...jointRow("701", "message-701", 6, 0), readState: cursorBelowLive } as never);
    assert.deepEqual(afterAnswer, { unread: 0, seq: "701" }, "cleared 1->0, latestActivitySeq unchanged (AndyLok: seq_changed=none)");
    assert.equal(getAcceptedReadState(SERVER, "channel-j")?.maxReadSeq, 700, "the answer's own read is below the live message");
    assert.equal(channelRow().unreadCount, 1, "re-counted from the loaded messages, no new message");
    assert.deepEqual(flipTrail(), ["in_place_patch:to_unread", "background_reread:to_read", "local_projection:to_unread"]);
    assert.deepEqual(clearCoveredSeqs(), ["-"], "the answer's own count cleared it, no projection");
  } finally { restore(); }
});

// ---- #67 (AndyLok 5ad531ad, Tenny 5304dc55): a GET /messages/sync for J across the list answer ----
//
// No read write, no GET /channels/unread; a /messages/sync alongside the
// inbox GET. A targeted sync marks J's window `loadingGap` while it is in
// flight (messageStore syncGap), so the live message's projection is
// incomplete and NOT stored (readStateSync rememberAcceptedReadStateProjection
// keeps the last complete one: J read through 700, unread 0). The list answer
// WITHOUT the message (same read version: no read write, so the stored
// projection is not dropped; its latest activity 700, at the read) is kept by
// preserveNewerChannelActivity (seq 701, count 1), then lowered by
// applyKnownReadStateProjectionsToItems with that stale projection (proof:
// the answer's latest activity 700 <= the projection's read 700). The sync
// answer then completes the window: its projection (unread 1) is published
// and re-counts the row (applyReadStateProjection, local_projection).

const { consumeReadStateSnapshotRows, getAcceptedReadStateProjection } = await import("../src/store/readStateSync");

/** J's read: through 700, version 2, its latest activity 700 (the message before the live one). */
const readAt700 = { kind: "present", maxReadSeq: "700", readStateVersion: 2, markedUnread: false, latestActivity: { messageId: "message-700", seq: "700" } };

/**
 * J loaded through 700 under readAt700 with a stored complete projection
 * (unread 0, from a sync that brought nothing); a second sync for J in flight
 * (answered with `syncPage` on release); the live message 701; then the
 * list answer `answer` and the sync answer in `order`.
 */
async function liveSyncAndAnswer(order: "list_then_sync" | "sync_then_list", answer: InboxItem, syncPage: Message[]) {
  useMessageStore.setState({ channelMessages: { "channel-j": [{ ...liveMessage(700, 5), id: "message-700" }] } } as never);
  consumeReadStateSnapshotRows(SERVER, [{ scopeId: "channel-j", readState: readAt700 as never }]);
  served = [answer];
  const listGet = api.get;
  let syncAnswer: () => Promise<Message[]> = async () => [];
  api.get = (async (url: string, config?: never) => {
    if (!url.startsWith("/messages/sync?")) return listGet(url, config);
    return { data: await syncAnswer(), headers: {} };
  }) as typeof api.get;
  await useMessageStore.getState().syncGap("channel-j");
  const stored = getAcceptedReadStateProjection(SERVER, "channel-j");
  assert.equal(stored?.complete, true);
  assert.equal(stored?.unreadCount, 0, "a complete projection, J read through 700");

  let release: () => void = () => {};
  syncAnswer = () => new Promise<Message[]>((resolve) => { release = () => resolve(syncPage); });
  const sync = useMessageStore.getState().syncGap("channel-j");
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(useMessageStore.getState().channelWindowMeta["channel-j"]?.loadingGap, true, "J's window has a read in flight");

  socketHandler("message:new")(liveMessage(701, 6));
  const raised = { unread: channelRow().unreadCount, seq: channelRow().latestActivitySeq };
  assert.equal(getAcceptedReadStateProjection(SERVER, "channel-j")?.unreadCount, 0, "the live message's projection was incomplete: the stored one is still unread 0");

  const steps: Record<string, { unread: number; seq: string | null }> = {};
  const snap = () => ({ unread: channelRow().unreadCount, seq: channelRow().latestActivitySeq });
  if (order === "sync_then_list") {
    release();
    await sync;
    steps.afterSync = snap();
    await vi.advanceTimersByTimeAsync(10);
    steps.afterList = snap();
  } else {
    await vi.advanceTimersByTimeAsync(10);
    steps.afterList = snap();
    release();
    await sync;
    steps.afterSync = snap();
  }
  return { raised, ...steps };
}

/** The list answer a moment behind: without the live message, at 700 (a joint row's seqs are the global messages.seq, #19019). */
const answerWithoutLive = () => ({ ...jointRow("700", "message-700", 5, 0), readState: readAt700 } as never);

// #67 fix (Tenny 438c6ffb): a stored projection applies only to a row it
// covers (projectInboxItem: the row's live activity seq at or below the
// projection's throughSeq). The kept row is at the live message 701, the
// stored projection was made through 700: it no longer lowers the row.

test("list then sync: the stale stored projection does not lower the kept row (no clear)", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    const steps = await liveSyncAndAnswer("list_then_sync", answerWithoutLive(), [liveMessage(701, 6)]);
    assert.deepEqual(steps.raised, { unread: 1, seq: "701" }, "in-place 0->1");
    assert.deepEqual(steps.afterList, { unread: 1, seq: "701" }, "kept: the projection does not cover 701");
    assert.deepEqual(steps.afterSync, { unread: 1, seq: "701" });
    assert.deepEqual(flipTrail(), ["in_place_patch:to_unread"]);
  } finally { restore(); }
});

test("list then sync, the sync page empty: no clear either (the live copy completes the window)", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    const steps = await liveSyncAndAnswer("list_then_sync", answerWithoutLive(), []);
    assert.deepEqual(steps.afterList, { unread: 1, seq: "701" });
    assert.deepEqual(steps.afterSync, { unread: 1, seq: "701" });
    assert.deepEqual(flipTrail(), ["in_place_patch:to_unread"]);
  } finally { restore(); }
});

test("sync then list: the sync answer stores the complete projection (unread 1), and the list answer keeps the row (no clear)", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    const steps = await liveSyncAndAnswer("sync_then_list", answerWithoutLive(), [liveMessage(701, 6)]);
    assert.deepEqual(steps.afterSync, { unread: 1, seq: "701" });
    assert.equal(getAcceptedReadStateProjection(SERVER, "channel-j")?.unreadCount, 1);
    assert.deepEqual(steps.afterList, { unread: 1, seq: "701" });
    assert.deepEqual(flipTrail(), ["in_place_patch:to_unread"]);
  } finally { restore(); }
});

// ---- #67 (AndyLok d04c176b): the live message itself starts the sync (trigger live_gap) ----
//
// J's window is open (the current channel), loaded through 700. The live
// message jumps the seq (seqs are server-wide): addMessage shows it and owes
// the hole (messageStore rememberPendingGapMessage -> hasGap in the same
// set), so its projection is incomplete and the stored one (through 700,
// unread 0) stays. The in-place patch raises the row 0->1. The gap fill
// starts on a 0 ms timer (liveGapFill scheduleGapFill): syncGap(live_gap)
// sets loadingGap and starts GET /messages/sync. Then the list answer without
// the live message, then the sync answer, in `order`.

/** A plain or joint channel row as served. */
function servedRow(channelType: "channel" | "joint", seq: string, messageId: string, second: When, unread: number): ChannelItem {
  return { ...jointRow(seq, messageId, second, unread), channelType } as ChannelItem;
}

async function liveGapSyncAndAnswer(order: "list_then_sync" | "sync_then_list", channelType: "channel" | "joint", servedFrontier = "700") {
  const live = liveMessage(705, 6);
  if (channelType === "channel") (live as unknown as { conversationContext: unknown }).conversationContext = { channelType: "channel" };
  useMessageStore.setState({ channelMessages: { "channel-j": [{ ...liveMessage(700, 5), id: "message-700" }] } } as never);
  consumeReadStateSnapshotRows(SERVER, [{ scopeId: "channel-j", readState: readAt700 as never }]);
  // The list answer a moment behind: without the live message, at 700.
  const readState = { ...readAt700, latestActivity: { messageId: "message-700", seq: servedFrontier } };
  served = [{ ...servedRow(channelType, "700", "message-700", 5, 0), readState } as never];
  const listGet = api.get;
  const syncUrls: string[] = [];
  let syncAnswer: () => Promise<Message[]> = async () => [];
  let releaseList: (() => void) | null = null;
  let holdList = false;
  api.get = (async (url: string, config?: never) => {
    if (url.startsWith("/messages/sync?")) {
      syncUrls.push(url);
      return { data: await syncAnswer(), headers: {} };
    }
    if (url === "/channels/inbox" && holdList) await new Promise<void>((resolve) => { releaseList = resolve; });
    return listGet(url, config);
  }) as typeof api.get;
  await useMessageStore.getState().syncGap("channel-j");
  assert.equal(getAcceptedReadStateProjection(SERVER, "channel-j")?.unreadCount, 0, "a complete projection, J read through 700");
  syncUrls.length = 0;
  useMessageStore.setState({ currentChannelId: "channel-j", messages: useMessageStore.getState().channelMessages["channel-j"] });

  let releaseSync: () => void = () => {};
  syncAnswer = () => new Promise<Message[]>((resolve) => { releaseSync = () => resolve([live]); });
  holdList = true;
  socketHandler("message:new")(live);
  const raised = { unread: channelRow().unreadCount, seq: channelRow().latestActivitySeq };
  const meta = useMessageStore.getState().channelWindowMeta["channel-j"];
  const atPatch = { hasGap: meta?.hasGap ?? false, loadingGap: meta?.loadingGap ?? false, syncStarted: syncUrls.length };
  assert.equal(getAcceptedReadStateProjection(SERVER, "channel-j")?.unreadCount, 0, "the live message's projection was incomplete (the hole owed): the stored one stays");

  await vi.advanceTimersByTimeAsync(0);
  const afterTimer = { loadingGap: useMessageStore.getState().channelWindowMeta["channel-j"]?.loadingGap ?? false, syncUrls: [...syncUrls] };

  const snap = () => ({ unread: channelRow().unreadCount, seq: channelRow().latestActivitySeq });
  const steps: Record<string, { unread: number; seq: string | null }> = {};
  const answerList = async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    // A joint row's patch asks for the list itself; a plain row's does not
    // (its row took the message in place): its list read comes for another reason.
    assert.equal(releaseList !== null, channelType === "joint", "the patch's own list re-read");
    if (!releaseList) {
      requestInboxBackgroundRefresh("message_new");
      await vi.advanceTimersByTimeAsync(10_000);
    }
    assert.ok(releaseList, "the list re-read is in flight");
    releaseList!();
    await vi.advanceTimersByTimeAsync(10);
    steps.afterList = snap();
  };
  const answerSync = async () => {
    releaseSync();
    await vi.advanceTimersByTimeAsync(10);
    steps.afterSync = snap();
  };
  if (order === "list_then_sync") { await answerList(); await answerSync(); } else { await answerSync(); await answerList(); }
  return { raised, atPatch, afterTimer, ...steps };
}

for (const channelType of ["joint", "channel"] as const) {
  for (const order of ["list_then_sync", "sync_then_list"] as const) {
    test(`live_gap (${channelType} row, ${order}): the live message's own gap sync and a stale list answer do not clear the row`, async () => {
      // As an earlier answer left it: its read-state activity at 700.
      reset([{ ...servedRow(channelType, "700", "message-700", 5, 0), readStateLatestActivitySeq: "700" }]);
      try {
        const steps = await liveGapSyncAndAnswer(order, channelType);
        assert.deepEqual(steps.raised, { unread: 1, seq: "705" }, "in-place 0->1");
        assert.deepEqual(steps.atPatch, { hasGap: true, loadingGap: false, syncStarted: 0 }, "at the patch: the hole owed, no sync yet");
        assert.equal(steps.afterTimer.loadingGap, true, "the 0 ms gap fill: loadingGap, then the sync request");
        assert.equal(steps.afterTimer.syncUrls.length, 1);
        assert.match(steps.afterTimer.syncUrls[0], /trigger=live_gap/);
        assert.match(steps.afterTimer.syncUrls[0], /channel_id=channel-j/);
        assert.deepEqual(steps.afterList, { unread: 1, seq: "705" }, "no 1->0 on the stale list answer");
        assert.deepEqual(steps.afterSync, { unread: 1, seq: "705" });
        assert.deepEqual(flipTrail(), ["in_place_patch:to_unread"]);
      } finally { restore(); }
    });
  }
}

// Why joint rows only (#67 point 3): a plain row's live message is taken by
// the per-row position rule (inboxRowPosition receiveLiveByPosition), which
// moves the row's read-state frontier with it (inboxRowAdvance movedFrontiers)
// and merges a list answer behind it by position, so projectInboxItem's
// frontier check (#244) already finds the stored projection short of the row.
// A joint row is not taken by position (its served seqs are in another space):
// its patch leaves the frontier where the last answer put it, and the keep
// takes the stale answer's. A plain row whose frontier was not at its shown
// seq when the message came (movedFrontiers leaves it) has the same gap: the
// live-activity check covers it too.
test("live_gap (plain row, its read-state frontier behind its shown seq, list then sync): no clear", async () => {
  reset([{ ...servedRow("channel", "700", "message-700", 5, 0), readStateLatestActivitySeq: "699" }]);
  try {
    const steps = await liveGapSyncAndAnswer("list_then_sync", "channel", "699");
    assert.deepEqual(steps.raised, { unread: 1, seq: "705" });
    assert.equal(channelRow().readStateLatestActivitySeq, "699", "the frontier did not move with the live message");
    assert.deepEqual(steps.afterList, { unread: 1, seq: "705" }, "no 1->0 on the stale list answer");
    assert.deepEqual(steps.afterSync, { unread: 1, seq: "705" });
    assert.deepEqual(flipTrail(), ["in_place_patch:to_unread"]);
  } finally { restore(); }
});

// #67 (Tenny d0ba0b12): a clear a stored projection makes carries that
// projection's covered-through seq on its activity:unread_flip.
test("a projection's clear carries its covered-through seq (lowered_by_projection_covered_seq)", async () => {
  reset([jointRow("700", "message-700", 5, 0)]);
  try {
    useMessageStore.setState({ channelMessages: { "channel-j": [{ ...liveMessage(700, 5), id: "message-700" }] } } as never);
    consumeReadStateSnapshotRows(SERVER, [{ scopeId: "channel-j", readState: readAt700 as never }]);
    api.get = (async () => ({ data: [], headers: {} })) as typeof api.get;
    await useMessageStore.getState().syncGap("channel-j");
    socketHandler("message:new")(liveMessage(701, 6));
    assert.equal(channelRow().unreadCount, 1);
    // Read through 701 elsewhere; the next re-count publishes a projection through 701, unread 0.
    consumeReadStateSnapshotRows(SERVER, [{ scopeId: "channel-j", readState: { ...readAt700, maxReadSeq: "701", readStateVersion: 3 } as never }]);
    await useMessageStore.getState().syncGap("channel-j");
    assert.equal(getAcceptedReadStateProjection(SERVER, "channel-j")?.throughSeq, 701);
    assert.equal(channelRow().unreadCount, 0);
    assert.deepEqual(flipTrail(), ["local_projection:to_unread", "local_projection:to_read"]);
    assert.deepEqual(clearCoveredSeqs(), ["701"]);
  } finally { restore(); }
});

test("the list path: a clear a stored projection makes carries its covered-through seq", async () => {
  // Served earlier with 1 unread at 701; this tab has 700 and 701 loaded under a read through 701.
  reset([{ ...jointRow("701", "message-701", 6, 1), firstUnreadMessageId: "message-701" }]);
  try {
    useMessageStore.setState({ channelMessages: { "channel-j": [{ ...liveMessage(700, 5), id: "message-700" }, liveMessage(701, 6)] } } as never);
    consumeReadStateSnapshotRows(SERVER, [{ scopeId: "channel-j", readState: { ...readAt700, maxReadSeq: "701", latestActivity: { messageId: "message-701", seq: "701" } } as never }]);
    const listGet = api.get;
    api.get = (async (url: string, config?: never) => (url.startsWith("/messages/sync?") ? { data: [], headers: {} } : listGet(url, config))) as typeof api.get;
    await useMessageStore.getState().syncGap("channel-j");
    assert.equal(getAcceptedReadStateProjection(SERVER, "channel-j")?.unreadCount, 0);
    // The row as an answer still counting 1 left it after that (its trail starts here).
    useInboxStore.setState({ items: [{ ...jointRow("701", "message-701", 6, 1), firstUnreadMessageId: "message-701" }] });
    flips = [];
    transitions = [];
    // A list answer still counting 1, without a read state: only the stored projection lowers it.
    served = [{ ...jointRow("701", "message-701", 6, 1), firstUnreadMessageId: "message-701" }];
    requestInboxBackgroundRefresh("message_new");
    await vi.advanceTimersByTimeAsync(10_000);
    assert.equal(channelRow().unreadCount, 0);
    assert.deepEqual(flipTrail(), ["background_reread:to_read"]);
    assert.deepEqual(clearCoveredSeqs(), ["701"]);
  } finally { restore(); }
});

test("the projection listener: a projection short of the row's live message does not lower it", async () => {
  // The row as the keep leaves it: at the live message 701, its read-state frontier the answer's 700.
  reset([{ ...jointRow("701", "message-701", 6, 1), readStateLatestActivitySeq: "700", firstUnreadMessageId: "message-701" }]);
  try {
    consumeReadStateSnapshotRows(SERVER, [{ scopeId: "channel-j", readState: readAt700 as never }]);
    useInboxStore.getState().applyReadStateProjection("channel-j", {
      unreadCount: 0, hasMention: false, firstUnreadMessageId: null, firstMentionMessageId: null, complete: true,
      throughSeq: 700, loadedSeqsAboveRead: [], readSeq: 700, loadedCount: 1, loadedMinSeq: 700,
    });
    assert.equal(channelRow().unreadCount, 1, "not covered: the row keeps its count");
    assert.deepEqual(flipTrail(), []);
    // One through the live message lowers it.
    useInboxStore.getState().applyReadStateProjection("channel-j", {
      unreadCount: 0, hasMention: false, firstUnreadMessageId: null, firstMentionMessageId: null, complete: true,
      throughSeq: 701, loadedSeqsAboveRead: [], readSeq: 701, loadedCount: 2, loadedMinSeq: 700,
    });
    assert.equal(channelRow().unreadCount, 0);
    assert.deepEqual(clearCoveredSeqs(), ["701"]);
  } finally { restore(); }
});
