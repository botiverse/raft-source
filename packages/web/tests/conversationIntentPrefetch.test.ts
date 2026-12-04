import assert from "node:assert/strict";
import api from "../src/api/client";
import { prefetchConversationForPath, prefetchConversationOnIntent } from "../src/navigation/conversationPrefetch";
import { latestPagePath } from "../src/store/channelPageQuery";
import { useChannelStore } from "../src/store/channelStore";
import { __setHeldReadClockForTest } from "../src/store/heldRead";
import { __resetMessagePagePrefetchForTest, latestPageRequest, takeMessagePage } from "../src/store/messagePagePrefetch";
import { __resetMessageHistoryRequestsForTests, useMessageStore } from "../src/store/messageStore";

// Fetch-on-intent: a mouse resting on a sidebar row sends the first read the
// click would, only for a conversation with no page fetched yet; the click's
// loader takes it from the same held slot.

const originalGet = api.get;
let gets: string[] = [];
let pending: Array<() => void> = [];
let hold = false;

beforeEach(() => {
  gets = [];
  pending = [];
  hold = false;
  __setHeldReadClockForTest(() => 1_000);
  __resetMessagePagePrefetchForTest();
  __resetMessageHistoryRequestsForTests();
  api.get = ((url: string) => {
    gets.push(url);
    const answer = { data: { messages: [] } };
    return hold ? new Promise((resolve) => pending.push(() => resolve(answer))) : Promise.resolve(answer);
  }) as typeof api.get;
  useChannelStore.setState({ channels: [{ id: "c1" }, { id: "c2" }], dmChannels: [{ id: "d1" }], loungeChannels: [] } as never);
  useMessageStore.setState({ currentUserId: "u1", historyFetchedChannels: {}, channelMessages: {}, transientFocusRequest: null, syncHorizon: "h1" } as never);
});

afterEach(() => {
  api.get = originalGet;
  __setHeldReadClockForTest();
  __resetMessagePagePrefetchForTest();
});

test("an unvisited channel's latest page is read, and the click's loader takes that read", () => {
  prefetchConversationOnIntent("channel", "c1", "/s/acme/channel/c2");
  assert.deepEqual(gets, [latestPagePath("c1")]);
  assert.ok(takeMessagePage(latestPageRequest("c1"), "u1"), "held for the view");
});

test("an unvisited DM is read too", () => {
  prefetchConversationOnIntent("dm", "d1", "/s/acme/channel/c2");
  assert.deepEqual(gets, [latestPagePath("d1")]);
});

test("nothing for a conversation with a fetched page, the one on screen, or one not in the lists", () => {
  useMessageStore.setState({ historyFetchedChannels: { c1: true } } as never);
  prefetchConversationOnIntent("channel", "c1", "/s/acme/channel/c2");
  prefetchConversationOnIntent("channel", "c2", "/s/acme/channel/c2");
  prefetchConversationOnIntent("channel", "c9", "/s/acme/channel/c2");
  prefetchConversationOnIntent("dm", "c1", "/s/acme/channel/c2");
  assert.deepEqual(gets, []);
});

test("resting on the same row again while its read is in flight does not read twice", () => {
  hold = true;
  prefetchConversationOnIntent("channel", "c1", "/s/acme/channel/c2");
  prefetchConversationOnIntent("channel", "c1", "/s/acme/channel/c2");
  assert.equal(gets.length, 1);
});

test("signed out: nothing", () => {
  useMessageStore.setState({ currentUserId: null } as never);
  prefetchConversationOnIntent("channel", "c1", "/s/acme/channel/c2");
  assert.deepEqual(gets, []);
});

test("a click while the hover's read is in flight joins it instead of sending another", () => {
  hold = true;
  prefetchConversationOnIntent("channel", "c1", "/s/acme/channel/c2");
  prefetchConversationForPath("/s/acme/channel/c1", "/s/acme/channel/c2");
  assert.deepEqual(gets, [latestPagePath("c1")]);
  assert.ok(takeMessagePage(latestPageRequest("c1"), "u1"), "held for the view");
});

test("a click after the hover's read answered reads again, and the view never takes the hover's answer", async () => {
  prefetchConversationOnIntent("channel", "c1", "/s/acme/channel/c2");
  await Promise.resolve();
  await Promise.resolve();
  prefetchConversationOnIntent("channel", "c1", "/s/acme/channel/c2");
  assert.equal(gets.length, 1, "resting again soon after the answer does not read again");
  prefetchConversationForPath("/s/acme/channel/c1", "/s/acme/channel/c2");
  assert.equal(gets.length, 2, "the click sends its own read");
  assert.ok(takeMessagePage(latestPageRequest("c1"), "u1"), "the click's read is held");
});

test("an answered hover read is never taken by the view", async () => {
  prefetchConversationOnIntent("channel", "c1", "/s/acme/channel/c2");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(takeMessagePage(latestPageRequest("c1"), "u1"), null);
});

test("nothing before the socket's starting sync horizon is known", () => {
  useMessageStore.setState({ syncHorizon: null } as never);
  prefetchConversationOnIntent("channel", "c1", "/s/acme/channel/c2");
  assert.deepEqual(gets, []);
});

test("a joined hover read that answers before the view mounts is still taken", async () => {
  hold = true;
  prefetchConversationOnIntent("channel", "c1", "/s/acme/channel/c2");
  prefetchConversationForPath("/s/acme/channel/c1", "/s/acme/channel/c2");
  pending.forEach((answer) => answer());
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(takeMessagePage(latestPageRequest("c1"), "u1"), "taken after its answer");
  assert.equal(gets.length, 1);
});
