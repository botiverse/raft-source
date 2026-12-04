import assert from "node:assert/strict";
import { AxiosError, AxiosHeaders } from "axios";
import type { AxiosRequestConfig } from "axios";
import api from "../src/api/client";
import {
  checkChannelAccess,
  isChannelAccessLost,
  noteChannelOpenResult,
  noteChannelReadError,
  resetChannelAccessLoss,
  useChannelAccessLossStore,
} from "../src/store/channelAccessLoss";
import { rememberChannelServer, resetChannelServerMemoForTests } from "../src/store/channelServerMemo";
import { useChannelStore } from "../src/store/channelStore";
import { useMessageStore } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";

// cs29: one refused `GET /messages/sync` marked a channel "lost" for the rest
// of the session ("You're no longer in this channel" on a channel the person
// still owned, until a restart). A sync refusal is now checked with
// `GET /channels/:id` on the same server first, and a later readable answer
// clears the mark.

const CHANNEL = "11111111-1111-4111-8111-111111111111";
const originalGet = api.get.bind(api);

type Call = { url: string; config?: AxiosRequestConfig };

function refusal(status: number, data: unknown): AxiosError {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError("refused", String(status), config, undefined, { status, statusText: "", headers: {}, config, data });
}
const NOT_FOUND = () => refusal(404, { error: "Channel not found or not visible" });

function server(id: string): Server {
  return {
    id,
    name: id,
    slug: id,
    ownerId: "owner-1",
    onboardingAgentId: null,
    hideHumansFromMembers: false,
    plan: "free",
    planDowngradedAt: null,
    role: "owner",
    createdAt: "2026-11-27T00:00:00.000Z",
  } as Server;
}

function mockGet(answer: (call: Call) => unknown): Call[] {
  const calls: Call[] = [];
  api.get = (async (url: string, config?: AxiosRequestConfig) => {
    const call = { url, config };
    calls.push(call);
    const result = await answer(call);
    return { data: result };
  }) as typeof api.get;
  return calls;
}

function headerOf(call: Call | undefined, name: string): unknown {
  return (call?.config?.headers as Record<string, unknown> | undefined)?.[name];
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  api.get = originalGet;
  resetChannelAccessLoss();
  resetChannelServerMemoForTests();
  useChannelStore.setState({ channels: [], dmChannels: [] });
});

test("a sync refusal is checked first: a readable channel is not marked lost", async () => {
  const calls = mockGet(() => ({ id: CHANNEL }));
  noteChannelReadError(CHANNEL, NOT_FOUND(), "server-a");
  assert.equal(isChannelAccessLost(CHANNEL), false, "not marked before the check answers");
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, `/channels/${CHANNEL}`);
  assert.equal(headerOf(calls[0], "X-Server-Id"), "server-a", "checked on the server the sync was about");
  assert.equal(isChannelAccessLost(CHANNEL), false);
});

test("a sync refusal the check confirms marks the channel lost", async () => {
  mockGet(() => { throw NOT_FOUND(); });
  noteChannelReadError(CHANNEL, NOT_FOUND(), "server-a");
  await flush();
  assert.equal(isChannelAccessLost(CHANNEL), true);
});

test("a check that fails for another reason (offline, 500) marks nothing", async () => {
  mockGet(() => { throw refusal(500, { error: "boom" }); });
  noteChannelReadError(CHANNEL, NOT_FOUND(), "server-a");
  await flush();
  assert.equal(isChannelAccessLost(CHANNEL), false);
});

test("a sync error that is no channel denial starts no check", async () => {
  const calls = mockGet(() => ({ id: CHANNEL }));
  noteChannelReadError(CHANNEL, refusal(403, { code: "not_server_member", error: "Not a member of this server" }), "server-a");
  await flush();
  assert.equal(calls.length, 0);
});

test("one check per channel at a time", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const calls = mockGet(async () => { await gate; throw NOT_FOUND(); });
  const first = checkChannelAccess(CHANNEL);
  const second = checkChannelAccess(CHANNEL);
  assert.equal(first, second);
  release();
  await first;
  assert.equal(calls.length, 1);
  assert.equal(isChannelAccessLost(CHANNEL), true);
});

test("a lost mark heals without a restart: a later readable check or open clears it", async () => {
  useChannelAccessLossStore.setState({ lost: { [CHANNEL]: true } });
  mockGet(() => ({ id: CHANNEL }));
  await checkChannelAccess(CHANNEL);
  assert.equal(isChannelAccessLost(CHANNEL), false, "a readable check clears it");

  useChannelAccessLossStore.setState({ lost: { [CHANNEL]: true } });
  noteChannelOpenResult(CHANNEL, null);
  assert.equal(isChannelAccessLost(CHANNEL), false, "a readable open (ensureChannel) clears it");
});

test("a check answering after the signed-in person changed marks nothing", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  mockGet(async () => { await gate; throw NOT_FOUND(); });
  const check = checkChannelAccess(CHANNEL);
  resetChannelAccessLoss();
  release();
  await check;
  assert.equal(isChannelAccessLost(CHANNEL), false);
});

test("syncGap does not read a channel another server listed while this one is current", async () => {
  rememberChannelServer(CHANNEL, "server-a");
  useServerStore.setState({ current: server("server-b") });
  const calls = mockGet(() => { throw NOT_FOUND(); });
  try {
    await useMessageStore.getState().syncGap(CHANNEL, { sinceSeq: 1 });
    await flush();
    assert.equal(calls.length, 0, "no sync sent with server-b's id for server-a's channel");
    assert.equal(isChannelAccessLost(CHANNEL), false);
  } finally {
    useServerStore.setState({ current: null });
  }
});

test("syncGap names the current server, and a refusal is checked there before marking", async () => {
  rememberChannelServer(CHANNEL, "server-b");
  useServerStore.setState({ current: server("server-b") });
  const calls = mockGet((call) => {
    if (call.url.startsWith("/messages/sync")) throw NOT_FOUND();
    return { id: CHANNEL };
  });
  try {
    await useMessageStore.getState().syncGap(CHANNEL, { sinceSeq: 1 });
    await flush();
    const sync = calls.find((c) => c.url.startsWith("/messages/sync"));
    const check = calls.find((c) => c.url === `/channels/${CHANNEL}`);
    assert.equal(headerOf(sync, "X-Server-Id"), "server-b");
    assert.equal(headerOf(check, "X-Server-Id"), "server-b");
    assert.equal(isChannelAccessLost(CHANNEL), false, "readable on the check: not lost");
  } finally {
    useServerStore.setState({ current: null });
  }
});

test("a refusal that answers after a server switch is not checked", async () => {
  useServerStore.setState({ current: server("server-a"), serverEpoch: 1 });
  const calls = mockGet((call) => {
    if (call.url.startsWith("/messages/sync")) {
      useServerStore.setState({ current: server("server-b"), serverEpoch: 2 });
      throw NOT_FOUND();
    }
    return { id: CHANNEL };
  });
  try {
    await useMessageStore.getState().syncGap(CHANNEL, { sinceSeq: 1 });
    await flush();
    assert.equal(calls.filter((c) => c.url === `/channels/${CHANNEL}`).length, 0);
    assert.equal(isChannelAccessLost(CHANNEL), false);
  } finally {
    useServerStore.setState({ current: null, serverEpoch: 0 });
  }
});

test("the channel list records each channel's server, so a later switch skips its sync", async () => {
  useServerStore.setState({ current: server("server-a"), serverEpoch: 1 });
  const calls = mockGet((call) => (call.url === "/channels" ? [{ id: CHANNEL, name: "all", type: "channel" }] : []));
  try {
    await useChannelStore.getState().loadChannels();
    useServerStore.setState({ current: server("server-b"), serverEpoch: 2 });
    calls.length = 0;
    await useMessageStore.getState().syncGap(CHANNEL, { sinceSeq: 1 });
    assert.equal(calls.length, 0, "server-a's channel is not synced while server-b is current");
    // With no server named, a check asks the channel's own server.
    await checkChannelAccess(CHANNEL);
    assert.equal(headerOf(calls[0], "X-Server-Id"), "server-a");
  } finally {
    useServerStore.setState({ current: null, serverEpoch: 0 });
  }
});

test("a mark landing on an open channel: the lost page's recheck asks again", async () => {
  let answer: () => unknown = () => { throw NOT_FOUND(); };
  const calls = mockGet(() => answer());
  const rechecks: Promise<void>[] = [];
  // Stands in for the lost page mounting as soon as the mark lands (useChannelAccessRecheck).
  const stop = useChannelAccessLossStore.subscribe((state) => {
    if (state.lost[CHANNEL]) rechecks.push(checkChannelAccess(CHANNEL));
  });
  try {
    noteChannelReadError(CHANNEL, NOT_FOUND());
    answer = () => ({ id: CHANNEL });
    await flush();
    await Promise.all(rechecks);
    assert.equal(calls.length, 2, "the recheck is a new request, not the settled one");
    assert.equal(isChannelAccessLost(CHANNEL), false, "a readable recheck heals the mark");
  } finally {
    stop();
  }
});
