/**
 * #244 step 3a: a persisted read of a row Activity already lists, still
 * showing the read, sends no re-read; its row is still judged by the next
 * first-window read (`inbox.inplace.reread`). Live messages and thread replies
 * re-read as before (a read of an unlisted row is #618's,
 * inboxReadPersistedRow.ts). Its flag inbox_read_inplace_v1 is retired
 * (#raft-feature-flag:#68), always on.
 *
 * The per-row position rule (inboxRowPosition.ts readPersistedSkipsListReread;
 * flag inbox_row_position_v1 retired, always on) takes a persisted read of
 * every listed row but a joint one, so step 3a is driven here on joint rows,
 * the rows it still serves.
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

const { useInboxStore, requestInboxBackgroundRefresh, cancelInboxBackgroundRefresh, INBOX_BACKGROUND_REFRESH_INTERVAL_MS } = await import("../src/store/inboxStore");
const { resetInPlaceDriftForTests } = await import("../src/store/inboxInPlaceUnread");
const { applyMessageChannelActivity } = await import("../src/store/channelRealtimeSync");
const { notifyChannelReadLocally, notifyChannelReadPersistedLocally } = await import("../src/store/readStateSync");
const { getCurrentPrincipalId } = await import("../src/store/principalRuntime");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { __setStateTransitionEmitterForTest } = await import("../src/utils/stateTransitionTrace");
const { useThreadStore } = await import("../src/store/threadStore");
const { default: api } = await import("../src/api/client");

const SERVER = "server-244";
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

function channelRow(overrides: Partial<ChannelItem> = {}): ChannelItem {
  const base = {
    kind: "channel",
    channelId: "channel-244",
    channelName: "general",
    channelType: "joint",
    lastMessageId: "message-1",
    latestActivitySeq: "100",
    firstUnreadMessageId: "message-1",
    firstMentionMessageId: null,
    lastMessageAt: "2026-11-11T10:00:00.000Z",
    lastMessagePreview: "first",
    lastMessageSenderType: "user",
    lastMessageSenderId: "user-2",
    lastMessageSenderName: "alice",
    senderAvatarUrl: null,
    unreadCount: 2,
    hasMention: false,
    ...overrides,
  };
  return { ...base, doneFrontierSeq: base.latestActivitySeq, readStateLatestActivitySeq: base.latestActivitySeq } as ChannelItem;
}

let served: ChannelItem[] = [];
let reads: Array<{ reason: unknown; trigger: unknown }> = [];
let hold: Promise<void> | null = null;
type Trace = { outcome: string; detail: string; attrs: Record<string, unknown> };
let traces: Trace[] = [];

function serve() {
  api.get = (async (url: string, config?: { headers?: Record<string, string> }) => {
    if (url !== "/channels/inbox") return { data: {}, headers: {} };
    reads.push({ reason: config?.headers?.["X-Raft-Fetch-Reason"], trigger: config?.headers?.["X-Raft-Fetch-Trigger"] });
    if (hold) await hold;
    return {
      headers: {},
      data: {
        items: served.map((item) => ({
          ...item,
          readState: {
            kind: "present",
            readStateVersion: 1,
            maxReadSeq: "0",
            latestActivity: { messageId: item.lastMessageId, seq: item.readStateLatestActivitySeq },
          },
        })),
        totalCount: served.length,
        totalUnreadCount: served.reduce((sum, item) => sum + item.unreadCount, 0),
        activeUnreadCount: served.reduce((sum, item) => sum + item.unreadCount, 0),
        hasMore: false,
      },
    };
  }) as typeof api.get;
}

function reset(items: InboxItem[]) {
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetInPlaceDriftForTests();
  useServerStore.setState({ current: { id: SERVER } as never, serverEpoch: 1 } as never);
  useInboxStore.setState({
    items, groups: [], filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: items.length,
    totalUnreadCount: 2, activeUnreadCount: 2, hasAcceptedWindow: true, savedWindow: false,
  });
  served = [];
  reads = [];
  hold = null;
  traces = [];
  __setStateTransitionEmitterForTest((name, attrs) => {
    if (name !== "slock.state.transition") return;
    const a = attrs as { key: { event: string; outcome: string }; meta: { outcomeDetail: string } } & Record<string, unknown>;
    if (a.key.event === "activity:inplace_check") traces.push({ outcome: a.key.outcome, detail: a.meta.outcomeDetail, attrs: a });
  });
  serve();
  vi.useFakeTimers();
}

function restore() {
  api.get = originalGet;
  api.post = originalPost;
  vi.useRealTimers();
  __setStateTransitionEmitterForTest(null);
  cancelInboxBackgroundRefresh();
}

/** The two notifications a thread read sends (threadStore clearThreadUnread): cleared here, then persisted. */
function readAndPersist(channelId = "channel-244") {
  notifyChannelReadLocally(channelId);
  notifyChannelReadPersistedLocally({ channelId, serverId: SERVER, serverEpoch: 1, principalId: getCurrentPrincipalId() });
}

function liveMessage(): Message {
  return {
    id: "message-9", channelId: "channel-other", seq: 9, content: "hi", senderType: "user",
    senderId: "user-2", senderName: "alice", createdAt: "2026-11-11T10:00:05.000Z",
  } as Message;
}

test("a persisted read of a listed row sends no re-read; the next read judges it as skipped", async () => {
  reset([channelRow()]);
  try {
    readAndPersist();
    await vi.advanceTimersByTimeAsync(INBOX_BACKGROUND_REFRESH_INTERVAL_MS * 2);
    assert.deepEqual(reads, [], "no GET /channels/inbox for the read");
    const row = useInboxStore.getState().items[0];
    assert.equal(row.unreadCount, 0);
    assert.equal(useInboxStore.getState().totalUnreadCount, 0, "the in-place read is the result");

    // A later event's re-read judges the row the read left (one noop in 20 is sent: the first).
    served = [channelRow({ unreadCount: 0, firstUnreadMessageId: null })];
    requestInboxBackgroundRefresh("message_new");
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(reads, [{ reason: "realtime_fallback", trigger: "message_new" }]);
    assert.equal(traces.length, 1);
    assert.equal(traces[0].outcome, "noop");
    assert.equal(traces[0].attrs["inbox.inplace.trigger"], "read_persisted");
    assert.equal(traces[0].attrs["inbox.inplace.reread"], "skipped");
    assert.match(traces[0].detail, /^trigger=read_persisted;existed=1;result=match;.*;reread=skipped(;|$)/);
  } finally { restore(); }
});

test("a skipped read the server disagrees with is still recorded as drift", async () => {
  // The row already shows the read (cleared elsewhere), so only the persisted read lands here. A read made here
  // (readAndPersist) holds the joint row read over an answer at the message read, for the stale-list bound
  // (#raft-architecture:#67 inboxJointLiveKeep.ts, pinned in inboxJointLiveKeep.test.ts): no drift on screen then.
  reset([channelRow({ unreadCount: 0, firstUnreadMessageId: null })]);
  try {
    notifyChannelReadPersistedLocally({ channelId: "channel-244", serverId: SERVER, serverEpoch: 1, principalId: getCurrentPrincipalId() });
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(reads, []);
    served = [channelRow({ unreadCount: 1 })];
    requestInboxBackgroundRefresh("thread_reply");
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(traces.length, 1);
    assert.equal(traces[0].outcome, "conflict");
    assert.equal(traces[0].attrs["inbox.inplace.result"], "unread");
    assert.equal(traces[0].attrs["inbox.inplace.field"], "unread", "every conflict says what differs (#raft-architecture:#67)");
    assert.match(traces[0].detail, /;field=unread/);
    assert.equal(traces[0].attrs["inbox.inplace.check_id"], undefined);
    assert.equal(traces[0].attrs["inbox.inplace.reread"], "skipped");
  } finally { restore(); }
});

test("a persisted read of a row the list does not show is #618's: nothing read on a settled list with no more rows", async () => {
  reset([channelRow()]);
  try {
    readAndPersist("channel-unlisted");
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(reads, [], "inboxReadPersistedRow.ts; its re-read cases: tests/inboxReadPersistedRow.test.ts");
  } finally { restore(); }
});

test("under the Unread filter the read row leaves the list, so its persisted read re-reads", async () => {
  reset([channelRow()]);
  useInboxStore.setState({ filter: "unread" });
  try {
    readAndPersist();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(useInboxStore.getState().items.length, 0);
    // A filtered re-read also asks for the unfiltered count: both carry the trigger.
    assert.ok(reads.length > 0);
    assert.ok(reads.every((read) => read.reason === "realtime_fallback" && read.trigger === "read_persisted"));
  } finally { restore(); }
});

test("a listed row showing unread again (a reply after the read) re-reads", async () => {
  reset([channelRow()]);
  try {
    // Persisted without the local clear, the row still shows unread.
    notifyChannelReadPersistedLocally({ channelId: "channel-244", serverId: SERVER, serverEpoch: 1, principalId: getCurrentPrincipalId() });
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(reads, [{ reason: "realtime_fallback", trigger: "read_persisted" }]);
  } finally { restore(); }
});

test("a persisted read while an Activity read is in flight still re-reads after it", async () => {
  reset([channelRow()]);
  let release: () => void = () => undefined;
  hold = new Promise<void>((resolve) => { release = resolve; });
  try {
    const inFlight = useInboxStore.getState().loadInbox({ reset: true, background: true, reason: "reconnect" });
    await vi.advanceTimersByTimeAsync(0);
    readAndPersist();
    hold = null;
    release();
    await inFlight;
    await vi.advanceTimersByTimeAsync(INBOX_BACKGROUND_REFRESH_INTERVAL_MS);
    assert.deepEqual(reads, [
      { reason: "reconnect", trigger: undefined },
      { reason: "realtime_fallback", trigger: "read_persisted" },
    ]);
  } finally { restore(); }
});

test("the saved page from the last session (no window accepted yet) still re-reads", async () => {
  reset([channelRow({ unreadCount: 0, firstUnreadMessageId: null })]);
  useInboxStore.setState({ hasAcceptedWindow: false, savedWindow: true });
  try {
    notifyChannelReadPersistedLocally({ channelId: "channel-244", serverId: SERVER, serverEpoch: 1, principalId: getCurrentPrincipalId() });
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(reads, [{ reason: "realtime_fallback", trigger: "read_persisted" }]);
  } finally { restore(); }
});

test("reading a listed thread (threadStore clearThreadUnread) clears its row with no re-read", async () => {
  const thread = {
    kind: "thread",
    threadChannelId: "thread-244",
    parentMessageId: "parent-1",
    parentChannelId: "channel-244", parentChannelType: "joint",
    latestActivityMessageId: "reply-1",
    latestActivitySeq: "50",
    replyCount: 1,
    unreadCount: 2,
    hasMention: true,
    firstUnreadMessageId: "reply-1",
    firstMentionMessageId: "reply-1",
    lastActivityAt: "2026-11-11T10:00:00.000Z",
    lastReplyAt: "2026-11-11T10:00:00.000Z",
  } as unknown as InboxItem;
  reset([thread]);
  served = [{ ...thread, unreadCount: 0, hasMention: false, firstUnreadMessageId: null, firstMentionMessageId: null } as unknown as ChannelItem];
  const posted: string[] = [];
  api.post = (async (url: string) => { posted.push(url); return { data: {}, headers: {} }; }) as typeof api.post;
  try {
    useThreadStore.getState().clearThreadUnread("thread-244");
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(posted, ["/channels/thread-244/read-all"]);
    const row = useInboxStore.getState().items[0] as Extract<InboxItem, { kind: "thread" }>;
    assert.equal(row.unreadCount, 0);
    assert.equal(row.hasMention, false);
    assert.deepEqual(reads, []);
  } finally { restore(); }
});

test("live messages and thread replies still re-read", async () => {
  reset([channelRow()]);
  try {
    applyMessageChannelActivity(liveMessage(), requestInboxBackgroundRefresh, "message_new");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(INBOX_BACKGROUND_REFRESH_INTERVAL_MS);
    requestInboxBackgroundRefresh("thread_reply");
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(reads, [
      { reason: "realtime_fallback", trigger: "message_new" },
      { reason: "realtime_fallback", trigger: "thread_reply" },
    ]);
  } finally { restore(); }
});

// #244 (`mention=1/0` with `unread=0/0` after a skipped read): a task
// conversation counts its chat replies only, while the server's @ is any
// mention past the read cursor, so a lifecycle line that mentions the person
// lists the row with an @ and no unread. Reading it must take the @ too: the
// skipped re-read never brings the server's answer.
test("reading a row with an @ on an uncounted message clears the @ (no mention drift)", async () => {
  const task = {
    kind: "thread",
    threadChannelId: "thread-244",
    parentMessageId: "parent-1",
    parentChannelId: "channel-244", parentChannelType: "joint",
    latestActivityMessageId: "line-1",
    latestActivitySeq: "50",
    replyCount: 1,
    unreadCount: 0,
    hasMention: true,
    firstUnreadMessageId: null,
    firstMentionMessageId: "line-1",
    lastActivityAt: "2026-11-11T10:00:00.000Z",
    lastReplyAt: "2026-11-11T10:00:00.000Z",
  } as unknown as InboxItem;
  reset([task]);
  useInboxStore.setState({ totalUnreadCount: 0, activeUnreadCount: 0 });
  api.post = (async () => ({ data: {}, headers: {} })) as typeof api.post;
  try {
    useThreadStore.getState().clearThreadUnread("thread-244");
    await vi.advanceTimersByTimeAsync(0);
    const row = useInboxStore.getState().items[0] as Extract<InboxItem, { kind: "thread" }>;
    assert.equal(row.unreadCount, 0);
    assert.equal(row.hasMention, false, "the read took the @");
    assert.ok(row.firstMentionMessageId === null, "and its jump target");
    assert.equal(useInboxStore.getState().totalUnreadCount, 0);
    assert.deepEqual(reads, [], "a row showing the read skips its re-read");

    // The next answer (the server's: read, no @) agrees.
    served = [{ ...task, hasMention: false, firstMentionMessageId: null } as unknown as ChannelItem];
    requestInboxBackgroundRefresh("message_new");
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(traces.length, 1);
    assert.equal(traces[0].outcome, "noop");
    assert.match(traces[0].detail, /;result=match;unread=0\/0;mention=0\/0;/);
  } finally { restore(); }
});

test("a mention-only row (no count, its first unread is the @) keeps its @ through a read, and re-reads", async () => {
  const mentionOnly = channelRow({ unreadCount: 0, hasMention: true, firstUnreadMessageId: "message-1", firstMentionMessageId: "message-1" });
  reset([mentionOnly]);
  useInboxStore.setState({ totalUnreadCount: 0, activeUnreadCount: 0 });
  try {
    readAndPersist();
    const row = useInboxStore.getState().items[0] as ChannelItem;
    assert.equal(row.hasMention, true);
    assert.equal(row.firstMentionMessageId, "message-1");
    served = [mentionOnly];
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(reads, [{ reason: "realtime_fallback", trigger: "read_persisted" }], "a row still showing an @ is not the read's answer");
  } finally { restore(); }
});

// #244 / #triage:#367: `served_ahead` with ahead=0 and unread, @ and order all
// equal was sent as a conflict; nothing on screen differs from the answer.
test("an answer at a newer message that agrees on unread, @ and order is a match, not served_ahead", async () => {
  reset([channelRow()]);
  try {
    readAndPersist();
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(reads, []);
    served = [channelRow({ lastMessageId: "message-2", latestActivitySeq: "101", unreadCount: 0, firstUnreadMessageId: null })];
    requestInboxBackgroundRefresh("message_new");
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(traces.length, 1);
    assert.equal(traces[0].outcome, "noop");
    assert.equal(traces[0].attrs["inbox.inplace.result"], "match");
    assert.match(traces[0].detail, /;result=match;unread=0\/0;mention=0\/0;order=0\/0;ahead=0;behind=0;served_ahead=1;/);
  } finally { restore(); }
});

// #raft-architecture:#67: an answer ahead of the row that differs is the view
// ahead, not a conflict: `served_ahead` (noop) with its field and a check id;
// the next answer covering the row says whether the row converged.

/** A read of the joint row noted, then an answer at a newer message, with one unread: `served_ahead`. */
async function servedAheadOnce() {
  readAndPersist();
  await vi.advanceTimersByTimeAsync(0);
  // A newer message is later than the one read (an answer at the read message or older is held read: #67 inboxJointLiveKeep.ts).
  served = [channelRow({ lastMessageId: "message-2", latestActivitySeq: "101", lastMessageAt: "2026-11-11T10:00:05.000Z", unreadCount: 1, firstUnreadMessageId: "message-2" })];
  requestInboxBackgroundRefresh("message_new");
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(traces.length, 1);
  const first = traces[0];
  assert.equal(first.outcome, "noop", "not a conflict");
  assert.equal(first.attrs["inbox.inplace.result"], "served_ahead");
  assert.equal(first.attrs["inbox.inplace.field"], "unread");
  assert.equal(first.attrs["inbox.inplace.sample_rate"], "1");
  assert.equal(first.attrs["inbox.inplace.converged"], undefined);
  assert.match(String(first.attrs["inbox.inplace.check_id"]), /^[0-9a-f-]{16,}$/);
  assert.match(first.detail, /;result=served_ahead;unread=0\/1;.*;served_ahead_drift=unread;field=unread;check_id=/);
  return first;
}

/** The next list read, past the background throttle. */
async function nextListRead(trigger = "message_new") {
  await vi.advanceTimersByTimeAsync(INBOX_BACKGROUND_REFRESH_INTERVAL_MS * 2);
  requestInboxBackgroundRefresh(trigger as never);
  await vi.advanceTimersByTimeAsync(INBOX_BACKGROUND_REFRESH_INTERVAL_MS * 2);
}

test("served_ahead, then the next answer agrees with the row: served_ahead_followup converged=true (noop), same check id and sample rate", async () => {
  reset([channelRow()]);
  try {
    const first = await servedAheadOnce();
    // The row took the answer; the next one agrees.
    await nextListRead();
    assert.equal(traces.length, 2);
    const followup = traces[1];
    assert.equal(followup.outcome, "noop");
    assert.equal(followup.attrs["inbox.inplace.result"], "served_ahead_followup");
    assert.equal(followup.attrs["inbox.inplace.converged"], "true");
    assert.equal(followup.attrs["inbox.inplace.check_id"], first.attrs["inbox.inplace.check_id"]);
    assert.equal(followup.attrs["inbox.inplace.sample_rate"], first.attrs["inbox.inplace.sample_rate"]);
    assert.equal(followup.attrs["inbox.inplace.field"], "unread");
    assert.equal(followup.attrs["inbox.inplace.scope"], "list");
    // Settled: a later answer says nothing more of it.
    await nextListRead();
    assert.equal(traces.length, 2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    assert.equal(traces.length, 2, "no expiry after its follow-up");
  } finally { restore(); }
});

test("served_ahead, then the next answer still differs from the row: served_ahead_followup converged=false is a conflict under its field", async () => {
  reset([channelRow()]);
  try {
    const first = await servedAheadOnce();
    const shown = useInboxStore.getState().items[0];
    // The server's count moves on with no message here (no live patch): the row shown no longer agrees.
    served = [channelRow({ lastMessageId: "message-2", latestActivitySeq: "101", unreadCount: shown.unreadCount + 2, firstUnreadMessageId: "message-2" })];
    await nextListRead();
    assert.equal(traces.length, 2);
    const followup = traces[1];
    assert.equal(followup.outcome, "conflict");
    assert.equal(followup.attrs["inbox.inplace.result"], "served_ahead_followup");
    assert.equal(followup.attrs["inbox.inplace.converged"], "false");
    assert.equal(followup.attrs["inbox.inplace.field"], "unread");
    assert.equal(followup.attrs["inbox.inplace.check_id"], first.attrs["inbox.inplace.check_id"]);
    assert.equal(followup.attrs["inbox.inplace.sample_rate"], "1");
  } finally { restore(); }
});

test("served_ahead: a list answer that leaves the row out does not cover it; the next one that has it does", async () => {
  reset([channelRow()]);
  try {
    const first = await servedAheadOnce();
    const shown = useInboxStore.getState().items[0] as ChannelItem;
    served = [channelRow({ channelId: "channel-other", lastMessageAt: "2026-11-11T11:00:00.000Z" })];
    await nextListRead();
    assert.equal(traces.filter((trace) => String(trace.attrs["inbox.inplace.result"]).startsWith("served_ahead_")).length, 0, "no follow-up from an answer without the row");
    useInboxStore.setState({ items: [shown] });
    served = [shown];
    await nextListRead();
    const followups = traces.filter((trace) => trace.attrs["inbox.inplace.result"] === "served_ahead_followup");
    assert.equal(followups.length, 1);
    assert.equal(followups[0].attrs["inbox.inplace.converged"], "true");
    assert.equal(followups[0].attrs["inbox.inplace.check_id"], first.attrs["inbox.inplace.check_id"]);
  } finally { restore(); }
});

/** The row shown moved on to a newer message than the answer waiting to follow up has. */
function showNewerHere(shown: ChannelItem): ChannelItem {
  const newer = { ...shown, lastMessageId: "message-5", latestActivitySeq: "105", lastMessageAt: "2026-11-11T10:00:09.000Z" } as ChannelItem;
  useInboxStore.setState({ items: [newer] });
  return newer;
}

test("served_ahead: an answer behind the row shown here does not judge it; the next one that has caught up does (followup_rule=2)", async () => {
  reset([channelRow()]);
  try {
    const first = await servedAheadOnce();
    // A live message moved the row on; the next answer is still at the older message.
    const newer = showNewerHere(useInboxStore.getState().items[0] as ChannelItem);
    await nextListRead();
    assert.equal(traces.filter((trace) => String(trace.attrs["inbox.inplace.result"]).startsWith("served_ahead_")).length, 0, "no follow-up from an answer behind the row shown");
    useInboxStore.setState({ items: [newer] });
    served = [newer];
    await nextListRead();
    const followups = traces.filter((trace) => trace.attrs["inbox.inplace.result"] === "served_ahead_followup");
    assert.equal(followups.length, 1);
    assert.equal(followups[0].attrs["inbox.inplace.converged"], "true");
    assert.equal(followups[0].attrs["inbox.inplace.check_id"], first.attrs["inbox.inplace.check_id"]);
    assert.match(followups[0].detail, /;followup_rule=2/);
  } finally { restore(); }
});

test("served_ahead whose answers stay behind the row shown: served_ahead_expired with cause local_ahead, not followup_missing", async () => {
  reset([channelRow()]);
  try {
    const first = await servedAheadOnce();
    showNewerHere(useInboxStore.getState().items[0] as ChannelItem);
    await nextListRead();
    showNewerHere(useInboxStore.getState().items[0] as ChannelItem);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const expired = traces.filter((trace) => trace.attrs["inbox.inplace.result"] === "served_ahead_expired");
    assert.equal(expired.length, 1);
    assert.equal(expired[0].outcome, "noop");
    assert.equal(expired[0].attrs["inbox.inplace.not_judged_cause"], "local_ahead");
    assert.equal(expired[0].attrs["inbox.inplace.check_id"], first.attrs["inbox.inplace.check_id"]);
    assert.match(expired[0].detail, /;cause=local_ahead;followup_rule=2/);
    assert.equal(traces.filter((trace) => trace.attrs["inbox.inplace.result"] === "served_ahead_followup").length, 0);
  } finally { restore(); }
});

test("served_ahead no answer covers within 5 minutes: served_ahead_expired (followup_missing), same check id, field and sample rate", async () => {
  reset([channelRow()]);
  try {
    const first = await servedAheadOnce();
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    assert.equal(traces.length, 1, "still waiting just before 5 minutes");
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(traces.length, 2);
    const expired = traces[1];
    assert.equal(expired.outcome, "noop");
    assert.equal(expired.attrs["inbox.inplace.result"], "served_ahead_expired");
    assert.equal(expired.attrs["inbox.inplace.not_judged_cause"], "followup_missing");
    assert.equal(expired.attrs["inbox.inplace.check_id"], first.attrs["inbox.inplace.check_id"]);
    assert.equal(expired.attrs["inbox.inplace.field"], "unread");
    assert.equal(expired.attrs["inbox.inplace.sample_rate"], "1");
    assert.equal(expired.attrs["inbox.inplace.converged"], undefined);
    // Expired: a later answer has no follow-up to make.
    await nextListRead();
    assert.equal(traces.length, 2);
  } finally { restore(); }
});

test("served_ahead and the page hidden before an answer covers it: served_ahead_expired at once", async () => {
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  Object.defineProperty(globalThis, "document", { value: page, configurable: true });
  reset([channelRow()]);
  try {
    const first = await servedAheadOnce();
    page.visibilityState = "hidden";
    page.dispatchEvent(new Event("visibilitychange"));
    assert.equal(traces.length, 2);
    assert.equal(traces[1].attrs["inbox.inplace.result"], "served_ahead_expired");
    assert.equal(traces[1].attrs["inbox.inplace.not_judged_cause"], "followup_missing");
    assert.equal(traces[1].attrs["inbox.inplace.check_id"], first.attrs["inbox.inplace.check_id"]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    assert.equal(traces.length, 2, "expired once");
  } finally {
    restore();
    Reflect.deleteProperty(globalThis, "document");
  }
});
