/**
 * Agent Lounge v0: an open Lounge's room is asked for (useChannelRoom), and
 * the server acknowledges it with `channel:joined`. A message posted in the
 * Lounge after its history was read and before this connection was in the
 * room reached neither, so the acknowledgement re-reads the open Lounge from
 * its tail: the visible-scope catch-up `rooms:joined` already runs for the
 * rooms a person is in by membership. Only for the Lounge that is open: the
 * acknowledgements of a thread's room and of its parent channel's read nothing.
 */
import assert from "node:assert/strict";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
  clear() { this.map.clear(); }
}
const storage = new MemoryStorage();
const locationShim = { pathname: "/", hash: "" };
Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true });
Object.defineProperty(globalThis, "location", { value: locationShim, configurable: true });
Object.defineProperty(globalThis, "window", {
  value: {
    localStorage: storage, sessionStorage: storage, location: locationShim,
    setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  },
  configurable: true,
});

const { useChannelStore } = await import("../src/store/channelStore");
const { buildMainLayoutSocketBindings } = await import("../src/store/socketBridge");
type Channel = import("../src/store/channelStore").Channel;

const row = (overrides: Partial<Channel>): Channel => ({
  id: "channel-1", serverId: "server-1", name: "general", description: null, type: "channel", joined: true,
  createdAt: "2026-11-01T00:00:00.000Z", ...overrides,
});
const LOUNGE = row({ id: "lounge-1", name: "_lounge-nova-ab12", loungeAgentId: "agent-1", joined: false });
const OTHER_LOUNGE = row({ id: "lounge-2", name: "_lounge-kirby-cd34", loungeAgentId: "agent-2", joined: false });
const GENERAL = row({});

let catchUps = 0;

/** The bridge's handler for the server's acknowledgement of a room join, with a catch-up that only counts. */
function channelJoined(channelId: unknown) {
  const bindings = buildMainLayoutSocketBindings(
    { connected: true, emit() {}, on() {}, off() {}, onAny() {}, offAny() {}, disconnect() {}, connect() {} },
    () => {}, async () => { catchUps += 1; }, () => {}, () => {},
  );
  const binding = bindings.find((item) => item.event === "channel:joined");
  assert.ok(binding, "the bridge listens for the acknowledgement");
  binding.handler({ channelId });
}

beforeEach(() => {
  catchUps = 0;
  useChannelStore.setState({ channels: [GENERAL], dmChannels: [], loungeChannels: [LOUNGE, OTHER_LOUNGE], loading: false, dmsLoading: false });
});

afterEach(() => {
  locationShim.pathname = "/";
  useChannelStore.setState(useChannelStore.getInitialState(), true);
});

test("the acknowledgement of the open Lounge's room re-reads what is on screen, once", () => {
  locationShim.pathname = `/s/acme/channel/${LOUNGE.id}`;
  channelJoined(LOUNGE.id);
  assert.equal(catchUps, 1);
});

test("no other acknowledgement reads anything: a thread's room, its parent channel's, another Lounge's, or one that names no channel", () => {
  // A thread open in an ordinary channel: its own room and its parent channel's are both asked for (the thread panel).
  locationShim.pathname = `/s/acme/channel/${GENERAL.id}`;
  channelJoined("thread-1");
  channelJoined(GENERAL.id);
  // The Lounge is open, and another room is acknowledged: a thread of it, another Lounge kept in the store.
  locationShim.pathname = `/s/acme/channel/${LOUNGE.id}`;
  channelJoined("thread-2");
  channelJoined(OTHER_LOUNGE.id);
  channelJoined(undefined);
  assert.equal(catchUps, 0);
});
