import assert from "node:assert/strict";

class MemoryStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
}
Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: new MemoryStorage() });

const { default: api } = await import("../src/api/client");
const { BOOT_FETCHES_GLOBAL, __resetBootFetchesForTest } = await import("../src/boot/bootPrefetch");
const { forgetScroll, rememberScroll } = await import("../src/components/message/messageTimelineShared");
const { latestPagePath } = await import("../src/store/channelPageQuery");
const { useChannelStore } = await import("../src/store/channelStore");
const { __resetChannelWindowOpenForTest, openChannelWindow } = await import("../src/store/channelWindowOpen");
const { __resetMessagePagePrefetchForTest, latestPageRequest, prefetchMessagePage } = await import("../src/store/messagePagePrefetch");
const { __resetMessageHistoryRequestsForTests, useMessageStore } = await import("../src/store/messageStore");
const { preloadServerRoute } = await import("../src/store/preloadServerRoute");
const { useServerStore } = await import("../src/store/serverStore");
const { useUIStore } = await import("../src/store/uiStore");

// A thread link's main pane (the channel's window) is read as soon as the
// server is current (preloadServerRoute), only sent and held: nothing is
// written into the store or marked read until ChatPanel's loader takes it.

type Get = { url: string; config?: unknown };
const originalGet = api.get;
const originalEnsure = useChannelStore.getState().ensureChannel;
let gets: Get[] = [];
let answerHeaders: Record<string, string> = {};
/** Headers for one URL only (others get answerHeaders). */
let headersFor: Record<string, Record<string, string>> = {};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const pageGets = () => gets.filter((get) => get.url.startsWith("/messages/"));

beforeEach(() => {
  gets = [];
  answerHeaders = {};
  headersFor = {};
  sessionStorage.clear();
  forgetScroll("channel:c1");
  __resetChannelWindowOpenForTest();
  __resetMessagePagePrefetchForTest();
  __resetMessageHistoryRequestsForTests();
  __resetBootFetchesForTest();
  api.get = (async (url: string, config?: unknown) => {
    gets.push({ url, config });
    return { data: { messages: [{ id: "m1", channelId: "c1", seq: 7, content: "hi", senderId: "u2", createdAt: new Date(0).toISOString() }] }, headers: headersFor[url] ?? answerHeaders };
  }) as typeof api.get;
  useChannelStore.setState({ ensureChannel: (async () => null) as never });
  useServerStore.setState({ current: { id: "s1", slug: "acme" } as never });
  useUIStore.setState({ threadMaximized: false });
  useMessageStore.setState({ currentUserId: "u1", currentChannelId: null, channelMessages: {}, historyFetchedChannels: {}, unreadCounts: { c1: 3 }, syncHorizon: null, lastSeq: 0 } as never);
});

afterEach(() => {
  api.get = originalGet;
  useChannelStore.setState({ ensureChannel: originalEnsure });
  __resetBootFetchesForTest();
});

test("a thread link sends the channel's latest page and holds it: no store write, no read mark before ChatPanel mounts", async () => {
  preloadServerRoute("/s/acme/channel/c1", "?thread=c1:p1", "u1");
  await settle();
  assert.deepEqual(pageGets().map((get) => get.url), [latestPagePath("c1")], "the read loadMessages would send");
  const state = useMessageStore.getState();
  assert.equal(state.channelMessages.c1, undefined, "nothing written into the store");
  assert.equal(state.currentChannelId, null, "the channel is not opened");
  assert.equal(state.unreadCounts.c1, 3, "not marked read");

  // ChatPanel mounts: its loader takes the held page, then marks read.
  await openChannelWindow("c1", null);
  assert.equal(pageGets().length, 1, "no second request");
  assert.deepEqual(useMessageStore.getState().channelMessages.c1?.map((message) => message.id), ["m1"]);
  assert.equal(useMessageStore.getState().unreadCounts.c1 ?? 0, 0, "marked read at mount");
});

test("a reply's msg= keeps the channel's latest page; the parent's msg= (a context window) is left to ChatPanel", async () => {
  preloadServerRoute("/s/acme/channel/c1", "?thread=c1:p1&msg=r1", "u1");
  await settle();
  assert.deepEqual(pageGets().map((get) => get.url), [latestPagePath("c1")]);

  gets = [];
  __resetMessagePagePrefetchForTest();
  preloadServerRoute("/s/acme/channel/c1", "?thread=c1:p1&msg=p1", "u1");
  preloadServerRoute("/s/acme/channel/c1", "?msg=m5", "u1");
  await settle();
  assert.deepEqual(pageGets(), []);
});

test("a remembered position sends the window around it", async () => {
  rememberScroll("channel:c1", "m4");
  preloadServerRoute("/s/acme/channel/c1", "?thread=c1:p1", "u1");
  await settle();
  assert.deepEqual(pageGets(), [{ url: "/messages/context/m4", config: { params: { channelId: "c1" } } }]);
  assert.equal(useMessageStore.getState().channelMessages.c1, undefined);
});

test("a thread remembered maximized over this channel: nothing sent (the channel is not shown)", async () => {
  useUIStore.getState().toggleThreadMaximized("p1");
  useUIStore.setState({ threadMaximized: false });
  preloadServerRoute("/s/acme/channel/c1", "?thread=c1:p1", "u1");
  await settle();
  assert.deepEqual(pageGets(), []);

  // Another thread was the maximized one: this one opens beside its channel.
  preloadServerRoute("/s/acme/channel/c1", "?thread=c1:p2", "u1");
  await settle();
  assert.deepEqual(pageGets().map((get) => get.url), [latestPagePath("c1")]);
});

test("the boot script already sent the same read: nothing sent, ChatPanel's loader takes the boot read", async () => {
  const url = api.getUri({ url: latestPagePath("c1") });
  (globalThis as Record<string, unknown>)[BOOT_FETCHES_GLOBAL] = [{ u: url, h: {}, t: Date.now(), p: new Promise(() => {}) }];
  preloadServerRoute("/s/acme/channel/c1", "?thread=c1:p1", "u1");
  await settle();
  assert.deepEqual(pageGets(), []);
});

test("signed out or no user: nothing", async () => {
  preloadServerRoute("/s/acme/channel/c1", "?thread=c1:p1", null);
  useMessageStore.setState({ currentUserId: null } as never);
  preloadServerRoute("/s/acme/channel/c1", "?thread=c1:p1", "u1");
  await settle();
  assert.deepEqual(pageGets(), []);
});

test("the held page, the load's only history read, still gives the socket's first resume its sync start", async () => {
  answerHeaders = { "x-sync-horizon": "900", "x-sync-seq": "12" };
  preloadServerRoute("/s/acme/channel/c1", "?thread=c1:p1", "u1");
  await openChannelWindow("c1", null);
  assert.equal(pageGets().length, 1);
  assert.equal(useMessageStore.getState().syncHorizon, "900");
  assert.equal(useMessageStore.getState().lastSeq, 12);
});

test("a history read went out before the held page: the held page does not give the sync start", async () => {
  headersFor = { [latestPagePath("c1")]: { "x-sync-horizon": "900", "x-sync-seq": "12" } };
  // Another conversation's page was read first (its answer carries no sync start).
  await openChannelWindow("c2", null);
  preloadServerRoute("/s/acme/channel/c1", "?thread=c1:p1", "u1");
  await openChannelWindow("c1", null);
  assert.equal(pageGets().filter((get) => get.url === latestPagePath("c1")).length, 1, "the held page was taken");
  assert.notEqual(useMessageStore.getState().syncHorizon, "900");
  assert.notEqual(useMessageStore.getState().lastSeq, 12);
});

test("the held page was replaced by a click's read: ChatPanel reads again and that page does not give the sync start", async () => {
  headersFor = { [latestPagePath("c1")]: { "x-sync-horizon": "900", "x-sync-seq": "12" } };
  preloadServerRoute("/s/acme/channel/c1", "?thread=c1:p1", "u1");
  // A click on another conversation takes the slot before ChatPanel mounts.
  prefetchMessagePage(latestPageRequest("c2"), "u1", undefined, true);
  await settle();
  await openChannelWindow("c1", null);
  assert.equal(pageGets().filter((get) => get.url === latestPagePath("c1")).length, 2, "the held page was dropped; ChatPanel read again");
  assert.notEqual(useMessageStore.getState().syncHorizon, "900");
  assert.notEqual(useMessageStore.getState().lastSeq, 12);
});
