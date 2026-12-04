// Opening a conversation reaches the read cursor sync from several places (the
// first page landing, the scroll reaching the bottom, the gap read after
// sync:resume, focus catch-up). Once the server acknowledged a read through the
// newest seq, the repeats are not sent; anything that undoes that read (Mark as
// Unread here or on another device) sends it again.

import assert from "node:assert/strict";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}

Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true });

const { markCurrentBrowserTabActiveForAutoRead, useMessageStore } = await import("../src/store/messageStore");
const { useServerStore } = await import("../src/store/serverStore");
const { default: api } = await import("../src/api/client");
const { applyReadStateUpdate } = await import("../src/store/applyReadStateUpdate");
const { resetReadStateSyncForTests } = await import("../src/store/readStateSync");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");

const originalPost = api.post.bind(api);
const originalGet = api.get.bind(api);

const CHANNEL = "channel-open";

function message(seq: number) {
  return { id: `message-${seq}`, seq, channelId: CHANNEL, senderType: "user" as const, senderId: "user-2", content: `m${seq}`, createdAt: new Date(0).toISOString() };
}

function setup(postCalls: string[], answers: { read?: (seq: number) => object; readAll?: object } = {}) {
  let version = 10;
  api.post = (async (url: string, body?: { seq?: number }) => {
    postCalls.push(url);
    version += 1;
    if (url.endsWith("/read")) return { data: answers.read?.(body?.seq ?? 0) ?? { ok: true, maxReadSeq: body?.seq, readStateVersion: version } };
    if (url.endsWith("/read-all")) return { data: answers.readAll ?? { ok: true, seq: 30, readStateVersion: version } };
    if (url.endsWith("/unread")) return { data: { unreadCount: 1, maxReadSeq: 19, readStateVersion: version } };
    return { data: {} };
  }) as typeof api.post;
  api.get = (async () => ({ data: {} })) as typeof api.get;
  markCurrentBrowserTabActiveForAutoRead();
  useServerStore.setState({
    current: {
      id: "server-1", name: "Test Server", avatarUrl: null, slug: "test", ownerId: "user-1", onboardingAgentId: null,
      hideHumansFromMembers: false, plan: "free", planDowngradedAt: null, role: "owner", createdAt: new Date(0).toISOString(),
    },
    serverEpoch: 1,
  });
  useMessageStore.setState({
    channelMessages: { [CHANNEL]: [message(20)] },
    messages: [message(20)],
    currentChannelId: CHANNEL,
    unreadCounts: {},
    mentionFlags: {},
    hasNewer: false,
    isNearBottom: true,
  });
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  api.post = originalPost;
  api.get = originalGet;
  triggerServerReset();
  resetReadStateSyncForTests();
});

test("repeated reads of the same newest seq after its ack send one POST /read", async () => {
  const postCalls: string[] = [];
  setup(postCalls);
  const store = useMessageStore.getState();
  store.markCurrentChannelRead();
  await settle();
  store.markCurrentChannelRead();
  store.markChannelReadIfFocused(CHANNEL);
  await settle();
  assert.deepEqual(postCalls, [`/channels/${CHANNEL}/read`]);

  // A newer message is a new read.
  useMessageStore.setState({ messages: [message(20), message(21)], channelMessages: { [CHANNEL]: [message(20), message(21)] } });
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  assert.deepEqual(postCalls, [`/channels/${CHANNEL}/read`, `/channels/${CHANNEL}/read`]);
});

test("a read answered without a version (an older server) is sent again as before", async () => {
  const postCalls: string[] = [];
  setup(postCalls, { read: () => ({ ok: true }) });
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  assert.deepEqual(postCalls, [`/channels/${CHANNEL}/read`, `/channels/${CHANNEL}/read`]);
});

test("the read-all of a sidebar click covers the /read the opened page would send", async () => {
  const postCalls: string[] = [];
  setup(postCalls);
  await useMessageStore.getState().markRead(CHANNEL);
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  assert.deepEqual(postCalls, [`/channels/${CHANNEL}/read-all`]);
});

test("after Mark as Unread the same seq is read again", async () => {
  const postCalls: string[] = [];
  setup(postCalls);
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  // No chat panel shows it (Mark as Unread from the sidebar on another page), so no hold.
  await useMessageStore.getState().markUnread(CHANNEL);
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  assert.deepEqual(postCalls, [`/channels/${CHANNEL}/read`, `/channels/${CHANNEL}/unread`, `/channels/${CHANNEL}/read`]);
});

test("a newer read state from another device that moves the read point back sends the read again", async () => {
  const postCalls: string[] = [];
  setup(postCalls);
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  applyReadStateUpdate({ serverId: "server-1", scopeId: CHANNEL, maxReadSeq: 15, readStateVersion: 50, unreadCount: 1 });
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  assert.deepEqual(postCalls, [`/channels/${CHANNEL}/read`, `/channels/${CHANNEL}/read`]);
});

test("a mark as unread from another device sends the read again", async () => {
  const postCalls: string[] = [];
  setup(postCalls);
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  applyReadStateUpdate({ serverId: "server-1", scopeId: CHANNEL, maxReadSeq: 20, readStateVersion: 50, markedUnread: true });
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  assert.deepEqual(postCalls, [`/channels/${CHANNEL}/read`, `/channels/${CHANNEL}/read`]);
});

test("an ack that lands after the server changed is not remembered for the next identity", async () => {
  const postCalls: string[] = [];
  setup(postCalls);
  let release: (() => void) | undefined;
  const slowPost = api.post;
  api.post = (async (url: string, body?: { seq?: number }) => {
    await new Promise<void>((resolve) => { release = resolve; });
    return slowPost(url, body);
  }) as typeof api.post;
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  // The server changes (epoch bump) while the read is in flight, then its ack lands.
  useServerStore.setState({ serverEpoch: 2 });
  release?.();
  await settle();
  api.post = slowPost;
  useMessageStore.getState().markCurrentChannelRead();
  await settle();
  assert.deepEqual(postCalls, [`/channels/${CHANNEL}/read`, `/channels/${CHANNEL}/read`]);
});
