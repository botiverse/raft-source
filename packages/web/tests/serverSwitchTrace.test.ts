import assert from "node:assert/strict";
import "./helpers/domSetup";
import { MemoryTraceSink } from "@botiverse/raft-shared";
import { navigateToServerInPlace, serverChannelListCache } from "../src/navigation/serverSwitch";
import { __resetViewSwitchForTest, conversationView, reportViewList } from "../src/observability/viewSwitchSpan";
import { useAuthStore } from "../src/store/authStore";
import type { Channel } from "../src/store/channelStore";
import { channelsTable } from "../src/store/localTables";

// A switch to another server in place (navigation/serverSwitch.ts): timed as
// `web.view.switch` with `scope = server`, with what the device had of the
// new server's channel list.

const USER = "u5e40000-1111-4222-8333-444455556666";
const SERVER = "5e5e5e5e-1111-4222-8333-444455556666";
const CHANNEL = "c0ffee00-1111-4222-8333-444455556666";
const scope = { userId: USER, serverId: SERVER };
const row = { id: CHANNEL, name: "general", type: "channel" } as Channel;

const sink = new MemoryTraceSink();
let frames: Array<() => void> = [];

beforeEach(() => {
  sink.clear();
  frames = [];
  channelsTable.clear(scope);
  useAuthStore.setState({ user: { id: USER } as never });
  __resetViewSwitchForTest({ sink, raf: (callback) => { frames.push(callback); return () => {}; }, setTimer: () => () => {} });
});

afterEach(() => {
  channelsTable.clear(scope);
  __resetViewSwitchForTest();
});

test("the channel list cache is the device table's freshness for the new server", () => {
  assert.equal(serverChannelListCache(SERVER), "empty");
  channelsTable.hydrate(scope, [row]);
  assert.equal(serverChannelListCache(SERVER), "local", "kept from an earlier visit");
  channelsTable.replaceFromFullList(scope, [row]);
  assert.equal(serverChannelListCache(SERVER), "fresh", "loaded in this tab");
  useAuthStore.setState({ user: null, accessToken: null } as never);
  assert.equal(serverChannelListCache(SERVER), "empty", "nobody signed in");
});

test("navigating to another server starts a scope=server switch before the navigation, ended by the destination's list", () => {
  channelsTable.replaceFromFullList(scope, [row]);
  const navigated: Array<[string, unknown]> = [];
  navigateToServerInPlace({ id: SERVER, slug: "other" }, `/s/other/channel/${CHANNEL}`, (path, options) => navigated.push([path, options]), { replace: true });
  assert.deepEqual(navigated, [[`/s/other/channel/${CHANNEL}`, { replace: true }]]);

  reportViewList(conversationView(CHANNEL), "data");
  for (const frame of frames) frame();
  const [span] = sink.getAllSpans().filter((candidate) => candidate.name === "web.view.switch");
  assert.equal(span?.attrs?.scope, "server");
  assert.equal(span?.attrs?.channel_list_cache, "fresh");
  assert.equal(span?.attrs?.landing, "place");
  assert.equal(span?.attrs?.end, "rendered");
});

test("a server switch to a conversation still on screen (a joint channel) is timed, not skipped", () => {
  reportViewList(conversationView(CHANNEL), "data");
  for (const frame of frames) frame();
  frames = [];
  sink.clear();
  navigateToServerInPlace({ id: SERVER, slug: "other" }, `/s/other/channel/${CHANNEL}`, () => {}, undefined);
  reportViewList(conversationView(CHANNEL), "data");
  for (const frame of frames) frame();
  const [span] = sink.getAllSpans().filter((candidate) => candidate.name === "web.view.switch");
  assert.equal(span?.attrs?.scope, "server");
  assert.equal(span?.attrs?.end, "rendered");
});
