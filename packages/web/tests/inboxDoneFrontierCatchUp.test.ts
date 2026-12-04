/**
 * #proj-o11y:#53, the store's half: a Done written before the re-read that
 * brings an in-place-patched row's frontier up to what it showed. The Done
 * went through the old frontier, so the server keeps the row active, and the
 * re-read's newer read-state marker used to lift the local hold: the row came
 * back with no new message. Now a newer marker without newer activity keeps
 * the row out and Dones it again through the frontier it has now; newer
 * activity still shows it.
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

const { useInboxStore, getInboxItemKey } = await import("../src/store/inboxStore");
const { __setActivityDoneEmitterForTest } = await import("../src/utils/activityDoneTrace");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { default: api } = await import("../src/api/client");

const originalPost = api.post.bind(api);
const originalGet = api.get.bind(api);

const S1 = "100";

type ChannelItem = Extract<InboxItem, { kind: "channel" | "dm" }>;

function makeChannelItem(overrides: Partial<ChannelItem> = {}): ChannelItem {
  const base = {
    kind: "channel",
    channelId: "channel-5690",
    channelName: "general",
    channelType: "channel",
    lastMessageId: "message-1",
    latestActivitySeq: S1,
    firstUnreadMessageId: null,
    firstMentionMessageId: null,
    lastMessageAt: "2026-07-30T00:00:00.000Z",
    lastMessagePreview: "hello",
    lastMessageSenderType: "user",
    lastMessageSenderId: "user-2",
    lastMessageSenderName: "alice",
    unreadCount: 0,
    hasMention: false,
    ...overrides,
  };
  return {
    ...base,
    doneFrontierSeq: overrides.doneFrontierSeq === undefined
      ? base.latestActivitySeq
      : overrides.doneFrontierSeq,
    readStateLatestActivitySeq: base.latestActivitySeq,
  } as ChannelItem;
}

function resetInbox(items: InboxItem[] = []) {
  triggerServerReset();
  // loadInbox is server-scoped: a real load always has a current server, and
  // #632 C1 folds the authority union under THAT identity. Without it the
  // adapter correctly reports "no identity" and yields no marker.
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

function restoreApi() { api.post = originalPost; api.get = originalGet; }

async function flushPromises() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

/** Serve a fixed payload from the Activity list endpoint. */
function serveItems(items: InboxItem[]) {
  api.get = (async () => ({
    data: {
      // A real server payload carries the readState union; loadInbox folds it
      // through the adapter and normalises the frontier onto each row. Serving
      // rows without it would model an exit that does not emit the union.
      items: items.map((item) => ({
        ...item,
        readState: {
          kind: "present",
          readStateVersion: 1,
          maxReadSeq: "0",
          latestActivity: (item as { readStateLatestActivitySeq?: string | null }).readStateLatestActivitySeq
            ? { messageId: "m", seq: (item as { readStateLatestActivitySeq?: string }).readStateLatestActivitySeq }
            : null,
        },
      })),
      totalCount: items.length,
      totalUnreadCount: items.reduce((sum, i) => sum + i.unreadCount, 0),
      hasMore: false,
    },
  })) as typeof api.get;
}

function visibleKeys(): string[] {
  return useInboxStore.getState().items.map((i) => getInboxItemKey(i));
}


type Posted = { url: string; body: { throughActivitySeq?: string } };

function capturePosts(): Posted[] {
  const posts: Posted[] = [];
  api.post = (async (url: string, body: Posted["body"]) => {
    posts.push({ url, body });
    return { data: { ok: true } };
  }) as typeof api.post;
  return posts;
}

const donePosts = (posts: Posted[]) => posts.filter((post) => post.url === "/channels/inbox/done");

/** Patched in place by a live message at 101; its frontiers still at 100. */
const patched = (overrides: Partial<ChannelItem> = {}) => ({
  ...makeChannelItem({ latestActivitySeq: "101", doneFrontierSeq: "100", unreadCount: 1, ...overrides }),
  readStateLatestActivitySeq: "100",
}) as ChannelItem;

let emitted: Array<{ name: string; attrs: Record<string, unknown> }> = [];
beforeEach(() => {
  emitted = [];
  __setActivityDoneEmitterForTest((name, attrs) => emitted.push({ name, attrs }));
});
afterEach(() => {
  __setActivityDoneEmitterForTest(null);
  restoreApi();
  resetInbox();
});

test("a frontier that catches up after the write keeps the row out and Dones it again through that frontier", async () => {
  const shown = patched();
  const posts = capturePosts();
  // The re-read: the same message 101, frontiers caught up with it, still active
  // on the server (its Done covered only 100).
  serveItems([makeChannelItem({ latestActivitySeq: "101", doneFrontierSeq: "101", unreadCount: 1 })]);
  resetInbox([shown]);

  await useInboxStore.getState().markDone(shown, { accepted: shown, clickedAtMs: Date.now() - 500 });
  await flushPromises();

  assert.deepEqual(visibleKeys(), [], "the row does not come back");
  assert.deepEqual(donePosts(posts).map((post) => post.body.throughActivitySeq), ["100", "101"], "Done again through the frontier that caught up");
  assert.equal(emitted.filter((event) => event.name === "slock.activity.item_reappeared").length, 0);
  const committed = emitted.filter((event) => event.name === "slock.activity.done_committed");
  assert.equal(committed.length, 1);
  assert.equal(committed[0]!.attrs.trigger, "frontier_catch_up");
  assert.equal(committed[0]!.attrs.was_unread_at_click, true);

  // A later answer with the same marker stays out, and asks for no third Done.
  await useInboxStore.getState().refreshInbox();
  await flushPromises();
  assert.deepEqual(visibleKeys(), []);
  assert.equal(donePosts(posts).length, 2);
});

test("newer activity after the write still shows the row, with no second Done", async () => {
  const shown = patched();
  const posts = capturePosts();
  const newer = makeChannelItem({ latestActivitySeq: "102", lastMessageId: "message-102", doneFrontierSeq: "102", unreadCount: 2 });
  serveItems([newer]);
  resetInbox([shown]);

  await useInboxStore.getState().markDone(shown, { accepted: shown });
  await flushPromises();

  assert.deepEqual(visibleKeys(), [getInboxItemKey(newer)], "a Done never hides activity it did not cover");
  assert.equal(donePosts(posts).length, 1);
  const reappeared = emitted.filter((event) => event.name === "slock.activity.item_reappeared");
  assert.equal(reappeared.length, 1);
  assert.equal(reappeared[0]!.attrs.cause, "suppression_marker_newer");
  assert.equal(reappeared[0]!.attrs.seq_changed, "both");
});

test("a frontier and marker past what the row showed show it, with no second Done: that activity was not shown", async () => {
  const shown = patched();
  const posts = capturePosts();
  // 102 committed between the list's display read and its frontier read.
  serveItems([{ ...makeChannelItem({ latestActivitySeq: "101", doneFrontierSeq: "102", unreadCount: 2 }), readStateLatestActivitySeq: "102" } as ChannelItem]);
  resetInbox([shown]);

  await useInboxStore.getState().markDone(shown, { accepted: shown });
  await flushPromises();

  assert.deepEqual(visibleKeys(), [getInboxItemKey(shown)]);
  assert.equal(donePosts(posts).length, 1);
  assert.equal(emitted.find((event) => event.name === "slock.activity.item_reappeared")?.attrs.cause, "suppression_marker_newer");
});

for (const [ahead, served] of [
  ["frontier", { doneFrontierSeq: "102", readStateLatestActivitySeq: "101" }],
  ["marker", { doneFrontierSeq: "101", readStateLatestActivitySeq: "102" }],
] as const) {
  test(`a ${ahead} alone past what the row showed shows it, with no second Done`, async () => {
    const shown = patched();
    const posts = capturePosts();
    serveItems([{ ...makeChannelItem({ latestActivitySeq: "101", unreadCount: 2 }), ...served } as ChannelItem]);
    resetInbox([shown]);

    await useInboxStore.getState().markDone(shown, { accepted: shown });
    await flushPromises();

    assert.deepEqual(visibleKeys(), [getInboxItemKey(shown)]);
    assert.equal(donePosts(posts).length, 1);
  });
}

test("a row from a server without Done frontiers is not Done again: that server would pick its latest", async () => {
  const shown = { ...patched(), doneFrontierSeq: undefined } as ChannelItem;
  const posts = capturePosts();
  serveItems([{ ...makeChannelItem({ latestActivitySeq: "101", unreadCount: 1 }), doneFrontierSeq: undefined } as ChannelItem]);
  resetInbox([shown]);

  await useInboxStore.getState().markDone(shown, { accepted: shown });
  await flushPromises();

  assert.deepEqual(visibleKeys(), [getInboxItemKey(shown)]);
  assert.equal(donePosts(posts).length, 1);
});

test("a joint row's caught-up marker shows it as before: its display seq is not in its frontier's domain", async () => {
  const shown = patched({ channelType: "joint" });
  const posts = capturePosts();
  serveItems([makeChannelItem({ channelType: "joint", latestActivitySeq: "101", doneFrontierSeq: "101", unreadCount: 1 })]);
  resetInbox([shown]);

  await useInboxStore.getState().markDone(shown, { accepted: shown });
  await flushPromises();

  assert.deepEqual(visibleKeys(), [getInboxItemKey(shown)]);
  assert.equal(donePosts(posts).length, 1);
  assert.equal(emitted.find((event) => event.name === "slock.activity.item_reappeared")?.attrs.seq_changed, "frontier");
});

test("a failed Done is traced as done_failed", async () => {
  const shown = patched();
  api.post = (async () => { throw new Error("boom"); }) as typeof api.post;
  serveItems([shown]);
  resetInbox([shown]);

  await useInboxStore.getState().markDone(shown, { accepted: shown });
  await flushPromises();

  assert.equal(emitted.find((event) => event.name === "slock.activity.item_reappeared")?.attrs.cause, "done_failed");
});
