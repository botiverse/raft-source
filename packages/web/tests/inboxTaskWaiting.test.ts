/**
 * "Waiting on you" on a task's Activity row (slock #16759, task_waiting_on_you_v0),
 * the store's side. The row's `waiting` is the server's, read with the row:
 * - every answer sets it, or takes it off, even on a row kept over the answer
 *   (a newer live reply it shows): it is state, not the row's position;
 * - `task:updated` handing the task to the reader re-reads the listed row
 *   (`?ids=`, trigger `task_waiting`) where `inbox_row_position_v1` is on, else
 *   the list; nothing is read where the flag is off, for a task that doesn't
 *   wait on the reader, or for a row that already shows this hold.
 */
import assert from "node:assert/strict";
import type { InboxItem } from "../src/store/inboxStore";
import type { Task } from "../src/store/taskStore";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true });

const { useInboxStore, cancelInboxBackgroundRefresh, INBOX_BACKGROUND_REFRESH_INTERVAL_MS } = await import("../src/store/inboxStore");
const { resetInPlaceDriftForTests } = await import("../src/store/inboxInPlaceUnread");
const { ROW_REREAD_DELAY_MS, resetInboxRowPositionForTests } = await import("../src/store/inboxRowPosition");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { useChannelStore } = await import("../src/store/channelStore");
const { useTaskStore } = await import("../src/store/taskStore");
const { applyTaskRealtimeChange } = await import("../src/store/taskRealtimeSync");
const { INBOX_ROW_POSITION_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY } = await import("@botiverse/raft-shared");
const { withServedTaskWaiting } = await import("../src/utils/taskWaiting");
const { default: api } = await import("../src/api/client");

const SERVER = "server-waiting";
const ME = "user-me";
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

const WAITING = { since: "2026-11-26T10:00:00.000Z", via: "assign", assignedBy: { type: "user", id: "user-bugen", name: "Bugen" }, reason: "You know it best" } as const;

type ThreadItem = Extract<InboxItem, { kind: "thread" }>;

/** A task row as the server serves it (`kind: "task"`). */
function servedTaskRow(over: Record<string, unknown> = {}) {
  return {
    kind: "task", threadChannelId: "task-conv-7", parentMessageId: null, parentChannelId: "channel-1", parentChannelName: "launch-week",
    parentChannelType: "channel", parentMessagePreview: "Ship it", parentMessageSenderType: "user", parentMessageSenderId: "",
    latestActivityPreview: "on it", latestActivitySenderType: "user", latestActivitySenderId: "user-bugen", latestActivitySenderName: "Bugen",
    latestActivityMessageId: "m-9", latestActivitySeq: "9", doneFrontierSeq: "9", readStateLatestActivitySeq: "9",
    firstUnreadMessageId: null, firstMentionMessageId: null, replyCount: 3, lastActivityAt: "2026-11-26T09:00:00.000Z", lastReplyAt: "2026-11-26T09:00:00.000Z",
    unreadCount: 0, hasMention: false, taskId: "task-7", taskNumber: 7, taskTitle: "Ship it", taskStatus: "in_progress", taskClaimedByName: null,
    ...over,
  };
}

/** The same row as the store holds it (folded into the thread arm). */
function listedTaskRow(over: Record<string, unknown> = {}): InboxItem {
  return { ...servedTaskRow(over), kind: "thread", conversationKind: "task", parentMessageId: "" } as unknown as InboxItem;
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: "task-7", messageId: "anchor-7", channelId: "channel-1", taskNumber: 7, title: "Ship it", status: "todo",
    claimedByType: "user", claimedById: ME, claimedAt: "2026-11-26T10:00:00.000Z", conversationChannelId: "task-conv-7",
    createdById: "user-bugen", createdByType: "user", createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-26T10:00:00.000Z",
    ...over,
  } as Task;
}

let served: Array<Record<string, unknown>> = [];
let reads: Array<{ ids: string | null; trigger: unknown }> = [];

function serve() {
  api.get = (async (url: string, config?: { params?: { ids?: string }; headers?: Record<string, string> }) => {
    if (url !== "/channels/inbox") return { data: {}, headers: {} };
    const ids = config?.params?.ids ?? null;
    reads.push({ ids, trigger: config?.headers?.["X-Raft-Fetch-Trigger"] });
    const wanted = ids ? new Set(ids.split(",")) : null;
    const items = served.filter((item) => !wanted || wanted.has(item.threadChannelId as string));
    return {
      headers: {},
      data: {
        items: items.map((item) => ({
          ...item,
          readState: { kind: "present", readStateVersion: 1, maxReadSeq: "9", latestActivity: { messageId: item.latestActivityMessageId, seq: item.readStateLatestActivitySeq } },
        })),
        ...(ids ? {} : { totalCount: items.length, totalUnreadCount: 0, activeUnreadCount: 0, hasMore: false }),
      },
    };
  }) as typeof api.get;
}

function reset(opts: { waitingFlag?: boolean; rowPosition?: boolean; items?: InboxItem[]; known?: Task | null } = {}) {
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetInPlaceDriftForTests();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never, serverEpoch: 1 } as never);
  setServerFeatureFlagForTests(SERVER, TASK_WAITING_ON_YOU_FEATURE_FLAG_KEY, opts.waitingFlag ?? true);
  setServerFeatureFlagForTests(SERVER, INBOX_ROW_POSITION_FLAG_KEY, opts.rowPosition ?? false);
  useMessageStore.setState({ currentUserId: ME, currentChannelId: "channel-open", unreadCounts: {} });
  useChannelStore.setState({ channels: [] as never, dmChannels: [] });
  useTaskStore.setState({ tasks: [], serverTasks: [], tasksByChannelId: opts.known ? { "channel-1": [opts.known] } : {} } as never);
  useInboxStore.setState({
    items: opts.items ?? [listedTaskRow()], groups: [], filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: 1, allCount: 1,
    totalUnreadCount: 0, activeUnreadCount: 0, hasAcceptedWindow: true, savedWindow: false,
  });
  served = [];
  reads = [];
  api.post = (async () => ({ data: {}, headers: {} })) as typeof api.post;
  serve();
  vi.useFakeTimers();
}

function restore() {
  api.get = originalGet;
  api.post = originalPost;
  vi.useRealTimers();
  cancelInboxBackgroundRefresh();
  resetInboxRowPositionForTests();
  resetServerFeatureFlagsForTests();
  useTaskStore.setState({ tasks: [], serverTasks: [], tasksByChannelId: {} } as never);
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(Math.max(INBOX_BACKGROUND_REFRESH_INTERVAL_MS, ROW_REREAD_DELAY_MS) * 4);
}

const shownRow = () => useInboxStore.getState().items[0] as ThreadItem;

test("a list read carries `waiting` onto the task row, and the next one without it takes it off; the row stays as it was", async () => {
  reset({ items: [] });
  try {
    served = [servedTaskRow({ waiting: WAITING })];
    await useInboxStore.getState().loadInbox({ reset: true });
    assert.deepEqual(shownRow().waiting, WAITING);
    served = [servedTaskRow()];
    await useInboxStore.getState().loadInbox({ reset: true });
    assert.equal(shownRow().waiting, undefined);
    assert.equal(useInboxStore.getState().items.length, 1);
    assert.equal(shownRow().latestActivityPreview, "on it");
    assert.equal(shownRow().lastActivityAt, "2026-11-26T09:00:00.000Z");
  } finally { restore(); }
});

test("a row kept over its answer (it shows a newer reply) still takes the answer's `waiting`", () => {
  const kept = listedTaskRow({ latestActivitySeq: "12", latestActivityPreview: "newer", waiting: WAITING });
  const without = withServedTaskWaiting(kept, servedTaskRow()) as ThreadItem;
  assert.equal(without.waiting, undefined);
  assert.equal(without.latestActivityPreview, "newer", "what the row shows stays");
  const back = withServedTaskWaiting(without, servedTaskRow({ waiting: WAITING })) as ThreadItem;
  assert.deepEqual(back.waiting, WAITING);
  assert.equal(withServedTaskWaiting(kept, servedTaskRow({ waiting: { ...WAITING } })), kept, "an equal `waiting` keeps the same row");
});

test("a row shown at a newer reply than its answer keeps what it shows and still takes the answer's `waiting`", async () => {
  const newer = { latestActivitySeq: "12", doneFrontierSeq: "12", readStateLatestActivitySeq: "12", latestActivityMessageId: "m-12", latestActivityPreview: "a newer reply", lastActivityAt: "2026-11-26T09:30:00.000Z" };
  reset({ rowPosition: true, items: [listedTaskRow({ ...newer, waiting: WAITING })] });
  try {
    served = [servedTaskRow()];
    await useInboxStore.getState().loadInbox({ reset: true });
    assert.equal(shownRow().latestActivityPreview, "a newer reply", "the row keeps its newer reply");
    assert.equal(shownRow().waiting, undefined, "the answer took `waiting` off");
  } finally { restore(); }
});

test("task:updated handing the task to me re-reads its row (?ids=, task_waiting), and the answer's `waiting` lands on it", async () => {
  reset({ rowPosition: true, known: task({ claimedById: "user-other" }) });
  try {
    served = [servedTaskRow({ waiting: WAITING })];
    applyTaskRealtimeChange(task());
    await settle();
    assert.deepEqual(reads, [{ ids: "task-conv-7", trigger: "task_waiting" }]);
    assert.deepEqual(shownRow().waiting, WAITING);
    assert.equal(shownRow().latestActivityPreview, "on it", "the row's preview is as it was");
  } finally { restore(); }
});

test("row positions off: the list is re-read (task_waiting)", async () => {
  reset({ rowPosition: false });
  try {
    served = [servedTaskRow({ waiting: WAITING })];
    applyTaskRealtimeChange(task());
    await settle();
    assert.deepEqual(reads, [{ ids: null, trigger: "task_waiting" }]);
    assert.deepEqual(shownRow().waiting, WAITING);
  } finally { restore(); }
});

test("a row showing an older hold is re-read when the task came back to me", async () => {
  reset({ rowPosition: true, items: [listedTaskRow({ waiting: WAITING })], known: task({ claimedById: "user-other" }) });
  try {
    const next = { ...WAITING, since: "2026-11-26T11:00:00.000Z", reason: "Back to you" };
    served = [servedTaskRow({ waiting: next })];
    applyTaskRealtimeChange(task({ claimedAt: "2026-11-26T11:00:00.000Z" }));
    await settle();
    assert.equal(reads.length, 1);
    assert.deepEqual(shownRow().waiting, next);
  } finally { restore(); }
});

for (const [name, opts, update] of [
  ["task_waiting_on_you_v0 off", { waitingFlag: false }, task()],
  ["the task went to someone else", {}, task({ claimedById: "user-other" })],
  ["the task is done", {}, task({ status: "done" })],
  ["the row already shows this hold (a status move)", { items: [listedTaskRow({ waiting: WAITING })], known: task() }, task({ status: "in_progress" })],
  ["the task's row isn't listed", { items: [] }, task()],
] as const) {
  test(`nothing is read: ${name}`, async () => {
    reset({ rowPosition: true, ...(opts as object) });
    try {
      served = [servedTaskRow({ waiting: WAITING })];
      applyTaskRealtimeChange(update);
      await settle();
      assert.deepEqual(reads, []);
    } finally { restore(); }
  });
}
