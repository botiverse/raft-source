/**
 * #triage:#823: a person pressed Done row after row (~290 rows in ~135 s on
 * 12-11 10:03Z). Each Done sent its write at once, and a thread's Done a
 * read-all after it; once the database slowed, 115 were in flight and the
 * production database stalled for two minutes. Done writes now go through a
 * per-server queue (inboxActivityWrites): at most three in flight, sent in the
 * order pressed, with no read-all after a thread's Done (the Done reads the
 * thread on the server). Rows still leave the list at once, and a row whose
 * write waits in the queue stays held however long it waits: its hold's cap
 * runs from the send.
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

const { useInboxStore, getInboxItemKey, INBOX_LOCAL_MUTATION_HOLD_MS } = await import("../src/store/inboxStore");
const { ACTIVITY_DONE_WRITES_IN_FLIGHT } = await import("../src/store/inboxActivityWrites");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { default: api } = await import("../src/api/client");

const originalPost = api.post.bind(api);
const originalGet = api.get.bind(api);

type ThreadItem = Extract<InboxItem, { kind: "thread" }>;
type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

function threadRow(n: number): ThreadItem {
  return {
    kind: "thread",
    threadChannelId: `thread-${n}`,
    parentMessageId: `parent-${n}`,
    parentChannelId: "channel-1",
    parentChannelName: "general",
    parentChannelType: "channel",
    parentMessagePreview: "parent",
    parentMessageSenderType: "user",
    parentMessageSenderId: "user-1",
    latestActivityPreview: "reply",
    latestActivitySenderType: "user",
    latestActivitySenderId: "user-2",
    latestActivityMessageId: `reply-${n}`,
    latestActivitySeq: "100",
    doneFrontierSeq: "100",
    readStateLatestActivitySeq: "100",
    firstUnreadMessageId: null,
    firstMentionMessageId: null,
    replyCount: 1,
    lastActivityAt: "2026-12-11T10:00:00.000Z",
    lastReplyAt: "2026-12-11T10:00:00.000Z",
    unreadCount: 1,
    hasMention: false,
    taskNumber: null,
    taskStatus: null,
    taskClaimedByName: null,
  } as ThreadItem;
}

function channelRow(n: number): ChannelItem {
  return {
    kind: "channel",
    channelId: `channel-${n}`,
    channelName: `c${n}`,
    channelType: "channel",
    lastMessageId: `message-${n}`,
    latestActivitySeq: "100",
    doneFrontierSeq: "100",
    readStateLatestActivitySeq: "100",
    firstUnreadMessageId: null,
    firstMentionMessageId: null,
    lastMessageAt: "2026-12-11T10:00:00.000Z",
    lastMessagePreview: "hello",
    lastMessageSenderType: "user",
    lastMessageSenderId: "user-2",
    lastMessageSenderName: "alice",
    unreadCount: 1,
    hasMention: false,
  } as ChannelItem;
}

function resetInbox(items: InboxItem[] = []) {
  triggerServerReset();
  useServerStore.setState({ current: { id: "server-1" } as never, serverEpoch: 1 } as never);
  useInboxStore.setState({
    items,
    groups: [],
    filter: "all",
    channelFilterId: null,
    loading: false,
    loadingMore: false,
    hasMore: false,
    loaded: true,
    totalCount: items.length,
    totalUnreadCount: items.reduce((sum, i) => sum + i.unreadCount, 0),
    activeUnreadCount: items.reduce((sum, i) => sum + i.unreadCount, 0),
    scrollTop: 0,
    focusedItemKey: null,
  });
}

/** The list endpoint lags the writes: it serves `items` (with their readState union, as a real server does). */
function serveItems(items: InboxItem[]) {
  api.get = (async () => ({
    data: {
      items: items.map((item) => ({
        ...item,
        readState: { kind: "present", readStateVersion: 1, maxReadSeq: "0", latestActivity: { messageId: "m", seq: "100" } },
      })),
      totalCount: items.length,
      totalUnreadCount: items.reduce((sum, i) => sum + i.unreadCount, 0),
      hasMore: false,
    },
  })) as typeof api.get;
}

type Write = { url: string; scope: string; serverId: string | undefined; settle: (ok: boolean) => void };

/** Every POST waits until the test settles it; `inFlight` and `maxInFlight` are counted per server. */
function holdWrites() {
  const writes: Write[] = [];
  const inFlight = new Map<string, number>();
  const maxInFlight = new Map<string, number>();
  api.post = ((url: string, body: { threadChannelId?: string; channelId?: string }, config?: { headers?: Record<string, string> }) => {
    const serverId = config?.headers?.["X-Server-Id"];
    const server = serverId ?? "(none)";
    inFlight.set(server, (inFlight.get(server) ?? 0) + 1);
    maxInFlight.set(server, Math.max(maxInFlight.get(server) ?? 0, inFlight.get(server)!));
    return new Promise<{ data: unknown }>((resolve, reject) => {
      writes.push({
        url,
        scope: body?.threadChannelId ?? body?.channelId ?? "",
        serverId,
        settle: (ok) => {
          inFlight.set(server, inFlight.get(server)! - 1);
          if (ok) resolve({ data: { ok: true } });
          else reject(new Error("Done failed"));
        },
      });
    });
  }) as typeof api.post;
  return { writes, maxInFlight };
}

async function flushPromises() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function visibleKeys(): string[] {
  return useInboxStore.getState().items.map((i) => getInboxItemKey(i));
}

// The clock keeps running; `advance` jumps it.
const realNow = Date.now.bind(Date);
let offset = 0;
const advance = (ms: number) => { offset += ms; };

beforeEach(() => {
  offset = 0;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
});
afterEach(() => {
  localStorage.removeItem("slock_access_token");
  vi.restoreAllMocks();
  api.post = originalPost;
  api.get = originalGet;
  resetInbox();
});

test("290 quick Dones: rows leave at once, at most 3 writes in flight per server, sent in the order pressed, no read-all", async () => {
  const rows = Array.from({ length: 290 }, (_, n) => (n % 2 === 0 ? threadRow(n) : channelRow(n)));
  const { writes, maxInFlight } = holdWrites();
  serveItems([]);
  resetInbox(rows);

  const dones = rows.map((row) => useInboxStore.getState().markDone(row));
  await flushPromises();
  assert.deepEqual(visibleKeys(), [], "every row left the list at once");
  assert.equal(writes.length, ACTIVITY_DONE_WRITES_IN_FLIGHT, "only the first three writes are sent");
  assert.equal(ACTIVITY_DONE_WRITES_IN_FLIGHT, 3);

  // A Done on another server's row (a swipe after a switch) has its own queue, named for that server.
  const elsewhere = useInboxStore.getState().markDone(channelRow(999), { serverId: "server-2", accepted: channelRow(999) });
  await flushPromises();
  assert.deepEqual(writes.map((write) => write.serverId).slice(-1), ["server-2"], "another server's queue is not behind this one's");

  // The database answers slowly, one write at a time, oldest first; each answer lets the next queued write go.
  for (let settled = 0; settled < rows.length + 1; settled += 1) {
    for (let tries = 0; !writes[settled] && tries < 20; tries += 1) await flushPromises();
    writes[settled]!.settle(true);
  }
  await Promise.all([...dones, elsewhere]);

  const own = writes.filter((write) => write.serverId === "server-1");
  assert.deepEqual(
    own.map((write) => write.scope),
    rows.map((row) => (row.kind === "thread" ? row.threadChannelId : row.channelId)),
    "one write per row, each named for its server, in the order pressed",
  );
  assert.deepEqual(new Set(writes.map((write) => write.url)), new Set(["/channels/threads/done", "/channels/inbox/done"]), "no read-all after a thread's Done (nor any other write)");
  assert.equal(maxInFlight.get("server-1"), 3, "never more than three of this server's writes in flight");
  assert.equal(maxInFlight.get("server-2"), 1);
  assert.deepEqual(visibleKeys(), []);
});

test("a row whose write waits in the queue stays held however long it waits; its cap runs from the send", async () => {
  const rows = [channelRow(1), channelRow(2), channelRow(3), channelRow(4)];
  const queuedKey = getInboxItemKey(rows[3]!);
  const { writes } = holdWrites();
  serveItems(rows); // the list still lists every row: it lags the writes
  resetInbox(rows);

  for (const row of rows) void useInboxStore.getState().markDone(row);
  await flushPromises();
  assert.deepEqual(writes.map((write) => write.scope), ["channel-1", "channel-2", "channel-3"], "the fourth write waits");

  advance(INBOX_LOCAL_MUTATION_HOLD_MS + 1_000);
  await useInboxStore.getState().refreshInbox();
  await flushPromises();
  assert.ok(visibleKeys().includes(getInboxItemKey(rows[0]!)), "a write in flight past its cap shows its row, as before");
  assert.ok(!visibleKeys().includes(queuedKey), "a row whose write has not been sent stays held");

  writes[0]!.settle(true); // a slot frees: the fourth write is sent now
  await flushPromises();
  assert.deepEqual(writes.map((write) => write.scope), ["channel-1", "channel-2", "channel-3", "channel-4"]);

  advance(INBOX_LOCAL_MUTATION_HOLD_MS - 1_000);
  await useInboxStore.getState().refreshInbox();
  await flushPromises();
  assert.ok(!visibleKeys().includes(queuedKey), "inside the cap from its send (long past the cap from its press): still held");

  advance(2_000);
  await useInboxStore.getState().refreshInbox();
  await flushPromises();
  assert.ok(visibleKeys().includes(queuedKey), "past the cap from its send: shown, as for any write in flight that long");

  for (const write of writes.slice(1)) write.settle(true);
  await flushPromises();
});

test("a queued write that fails puts its row back, as before", async () => {
  const rows = [channelRow(1), channelRow(2), channelRow(3), channelRow(4)];
  const { writes } = holdWrites();
  serveItems(rows);
  resetInbox(rows);

  const dones = rows.map((row) => useInboxStore.getState().markDone(row));
  await flushPromises();
  for (let settled = 0; settled < 3; settled += 1) {
    writes[settled]!.settle(true);
    await flushPromises();
  }
  assert.equal(writes.length, 4, "the queued write was sent once a slot freed");
  assert.ok(!visibleKeys().includes(getInboxItemKey(rows[3]!)));

  writes[3]!.settle(false);
  await Promise.all(dones);
  await flushPromises();
  assert.ok(visibleKeys().includes(getInboxItemKey(rows[3]!)), "the failed Done's row shows again");
});

/** An access token whose subject is `sub` (the request interceptor sends what is stored). */
function accessToken(sub: string): string {
  const payload = btoa(JSON.stringify({ type: "access", sub })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `header.${payload}.signature`;
}

test("a queued write is not sent once someone else has signed in (another tab or an account switch)", async () => {
  const rows = [channelRow(1), channelRow(2), channelRow(3), channelRow(4)];
  const { writes } = holdWrites();
  serveItems(rows);
  resetInbox(rows);
  localStorage.setItem("slock_access_token", accessToken("user-x"));

  const dones = rows.map((row) => useInboxStore.getState().markDone(row));
  await flushPromises();
  assert.equal(writes.length, 3, "the fourth write waits");

  localStorage.setItem("slock_access_token", accessToken("user-y")); // another tab signed in as someone else
  writes[0]!.settle(true);
  await flushPromises();
  assert.deepEqual(writes.map((write) => write.scope), ["channel-1", "channel-2", "channel-3"], "user-x's queued Done is not sent as user-y");

  writes[1]!.settle(true);
  writes[2]!.settle(true);
  await Promise.all(dones);
});

test("a write queued before a server switch is still sent to its own server", async () => {
  const rows = [channelRow(1), channelRow(2), channelRow(3), channelRow(4)];
  const { writes } = holdWrites();
  serveItems([]);
  resetInbox(rows);

  for (const row of rows) void useInboxStore.getState().markDone(row);
  await flushPromises();
  assert.equal(writes.length, 3);

  triggerServerReset();
  useServerStore.setState({ current: { id: "server-2" } as never, serverEpoch: 2 } as never);
  writes[0]!.settle(true);
  await flushPromises();
  assert.deepEqual(writes.map((write) => [write.scope, write.serverId]).slice(-1), [["channel-4", "server-1"]], "the Done pressed on server-1 goes to server-1");

  for (const write of writes.slice(1)) write.settle(true);
  await flushPromises();
});
