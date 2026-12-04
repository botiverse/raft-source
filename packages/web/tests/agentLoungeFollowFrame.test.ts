/**
 * Agent Lounge v0: the server's frame for a thread's follow state
 * (`notification_prefs:updated`, type `thread`), driven through the main
 * socket bridge's own handler. It is sent for every explicit follow and
 * unfollow, on every server the person has open: the DM list is read again
 * only for a thread of this server that is in a Lounge or cannot be placed.
 */
import assert from "node:assert/strict";
import { vi } from "vitest";
import "./helpers/domSetup";

const localStorageValues = new Map<string, string>();
if (typeof (globalThis as unknown as { localStorage?: Partial<Storage> }).localStorage?.getItem !== "function") {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => localStorageValues.get(key) ?? null,
      setItem: (key: string, value: string) => void localStorageValues.set(key, value),
      removeItem: (key: string) => void localStorageValues.delete(key),
      clear: () => localStorageValues.clear(),
      key: () => null,
      length: 0,
    } as Storage,
  });
}

const { buildMainLayoutSocketBindings } = await import("../src/store/socketBridge");
const { DM_LIST_READ_DELAY_MS, __resetLoungeFollowListingForTests } = await import("../src/store/loungeFollowListing");
const { useChannelStore } = await import("../src/store/channelStore");
const { useMessageStore } = await import("../src/store/messageStore");
const { useNotificationSettingsStore } = await import("../src/store/notificationSettingsStore");
const { markRwAnswered, resetRwFreshness } = await import("../src/store/rwFreshness");
const { AGENT_LOUNGE_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { useServerStore } = await import("../src/store/serverStore");
const { useThreadStore } = await import("../src/store/threadStore");
const { default: api } = await import("../src/api/client");
type Channel = import("../src/store/channelStore").Channel;

const originalGet = api.get;

const summary = (listed: boolean) => ({ channelId: "lounge-1", joined: false, listed, unreadCount: 0, mentionCount: 0 });
const LOUNGE: Channel = {
  id: "lounge-1", serverId: "server-1", name: "_lounge-nova-ab12", description: null, type: "channel",
  createdAt: "2026-11-01T00:00:00.000Z", loungeAgentId: "agent-1", joined: false, listed: false,
};
const DM: Channel = {
  id: "dm-1", serverId: "server-1", name: "dm-1", description: null, type: "dm", createdAt: "2026-11-01T00:00:00.000Z",
  peerType: "agent", peerId: "agent-1", lounge: summary(false),
};
const GENERAL: Channel = {
  id: "channel-1", serverId: "server-1", name: "general", description: null, type: "channel", createdAt: "2026-11-01T00:00:00.000Z", joined: true,
};

const threadSummary = (threadChannelId: string) => ({ threadChannelId, replyCount: 1, lastReplyAt: null, participantIds: [], unreadCount: 0, firstUnreadMessageId: null });

/** The bridge's own handler for the event, as MainLayout binds it. */
function frameHandler() {
  const binding = buildMainLayoutSocketBindings(
    {
      connected: true,
      emit: () => undefined,
      on: () => undefined,
      off: () => undefined,
      onAny: () => undefined,
      offAny: () => undefined,
      disconnect: () => undefined,
      connect: () => undefined,
    },
    () => undefined,
    async () => undefined,
    () => undefined,
    () => undefined,
  ).find((candidate) => candidate.event === "notification_prefs:updated");
  assert.ok(binding);
  return binding.handler as (payload: unknown) => void;
}

let version = 0;
/** A thread's level frame, newer than every one before it. */
const frame = (threadChannelId: string, serverId = "server-1") => ({ type: "thread", serverId, scopeId: threadChannelId, level: "all", prefsVersion: ++version });

function serveDmList(answer: () => unknown): string[] {
  const asked: string[] = [];
  api.get = (async (url: string) => {
    asked.push(url);
    return url === "/channels/dm" ? { data: answer() } : { data: { threads: [] }, headers: {} };
  }) as typeof api.get;
  return asked;
}
const dmListReads = (asked: string[]) => asked.filter((url) => url === "/channels/dm").length;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  useServerStore.setState({ current: { id: "server-1", slug: "acme", name: "Acme", role: "member" } } as never);
  setServerFeatureFlagForTests("server-1", AGENT_LOUNGE_FLAG_KEY, true);
  useChannelStore.setState({ channels: [GENERAL], dmChannels: [DM], loungeChannels: [LOUNGE], dmlessLounges: [], loading: false, dmsLoading: false });
  markRwAnswered("followed");
  // A thread in #general and one in the Lounge, each known as a message's menu knows it: by its summary and its parent message.
  useThreadStore.setState({ summaries: { "message-general": threadSummary("thread-general"), "message-lounge": threadSummary("thread-lounge") } });
  useMessageStore.setState({
    channelMessages: { "channel-1": [{ id: "message-general", channelId: "channel-1" }], "lounge-1": [{ id: "message-lounge", channelId: "lounge-1" }] },
  } as never);
});

afterEach(() => {
  __resetLoungeFollowListingForTests();
  vi.useRealTimers();
  api.get = originalGet;
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useThreadStore.setState(useThreadStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  useNotificationSettingsStore.getState().reset();
  useServerStore.setState(useServerStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
  resetRwFreshness();
});

test("a follow in an ordinary channel, as its frame arrives, does not read the DM list", async () => {
  const asked = serveDmList(() => ({ dms: [DM], lounges: [] }));
  frameHandler()(frame("thread-general"));
  await vi.advanceTimersByTimeAsync(DM_LIST_READ_DELAY_MS);
  assert.equal(dmListReads(asked), 0, "the thread is placed in #general by its summary and its parent message");
  assert.ok(asked.includes("/channels/threads/followed"), "the frame was handled: the followed list is read again");
});

test("a follow in a Lounge's thread, as its frame arrives, reads the DM list, whose answer lists the Lounge", async () => {
  const asked = serveDmList(() => ({ dms: [{ ...DM, lounge: summary(true) }], lounges: [] }));
  frameHandler()(frame("thread-lounge"));
  await vi.advanceTimersByTimeAsync(DM_LIST_READ_DELAY_MS);
  assert.equal(dmListReads(asked), 1);
  assert.equal(useChannelStore.getState().dmChannels[0]?.lounge?.listed, true);
  assert.equal(useChannelStore.getState().loungeChannels[0]?.listed, true);
});

test("a frame of another server the person has open reads nothing here, whatever its thread", async () => {
  const asked = serveDmList(() => ({ dms: [DM], lounges: [] }));
  const handle = frameHandler();
  handle(frame("thread-lounge", "server-2"));
  handle(frame("thread-of-that-server", "server-2"));
  await vi.advanceTimersByTimeAsync(DM_LIST_READ_DELAY_MS);
  assert.equal(dmListReads(asked), 0);
});

test("a frame for a thread the stores cannot place reads the DM list, once for a burst", async () => {
  const asked = serveDmList(() => ({ dms: [DM], lounges: [] }));
  const handle = frameHandler();
  handle(frame("thread-unknown"));
  handle(frame("thread-unknown-too"));
  await vi.advanceTimersByTimeAsync(DM_LIST_READ_DELAY_MS);
  assert.equal(dmListReads(asked), 1);
});
