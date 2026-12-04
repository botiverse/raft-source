import assert from "node:assert/strict";

import { PLACE_STORAGE_PREFIX } from "../src/hooks/placeMemoryKeys";
import { forgetDrafts } from "../src/store/draftStorage";
import { useRecentConversationStore } from "../src/store/recentConversationStore";
import { useSearchEntityUsageStore } from "../src/store/searchEntityUsageStore";
import {
  USER_LOCAL_STORE_PREFIX,
  forgetUserLocalStore,
  isScopeKeyForUser,
  onUserLocalStoreForgotten,
  pruneTimedEntries,
  readUserLocalItem,
  userLocalStorageKey,
  writeUserLocalItem,
} from "../src/store/userLocalStore";

class FakeStorage {
  items = new Map<string, string>();
  broken = false;
  get length() {
    return this.items.size;
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key: string) {
    if (this.broken) throw new Error("blocked");
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.broken) throw new Error("full");
    this.items.set(key, value);
  }
  removeItem(key: string) {
    if (this.broken) throw new Error("blocked");
    this.items.delete(key);
  }
}

const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let store: FakeStorage;

beforeEach(() => {
  store = new FakeStorage();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
  useRecentConversationStore.setState({ scopes: {} });
  useSearchEntityUsageStore.setState({ scopes: {} });
});

afterEach(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

test("userLocalStorageKey builds canonical raft:u:<userId>:<namespace> keys and rejects invalid parts", () => {
  assert.equal(userLocalStorageKey("u1", "recent-pages", "s1"), `${USER_LOCAL_STORE_PREFIX}u1:recent-pages:s1`);
  assert.equal(userLocalStorageKey("u1", "prefs"), `${USER_LOCAL_STORE_PREFIX}u1:prefs`);
  assert.equal(userLocalStorageKey("u/1", "ns", "a:b"), `${USER_LOCAL_STORE_PREFIX}u%2F1:ns:a%3Ab`);
  assert.equal(userLocalStorageKey(null, "ns"), null);
  assert.equal(userLocalStorageKey("u1", ""), null);
  assert.equal(userLocalStorageKey("u1", "bad:ns"), null);
  assert.equal(userLocalStorageKey("u1", "ns", null), null);
});

test("isScopeKeyForUser matches exact <serverId>:<userId> scopes without prefix, substring, or multi-colon collisions", () => {
  assert.equal(isScopeKeyForUser("s1:u1", "u1"), true);
  assert.equal(isScopeKeyForUser("s1:u10", "u1"), false);
  assert.equal(isScopeKeyForUser("s1:other_u1", "u1"), false);
  assert.equal(isScopeKeyForUser("s1:other:u1", "u1"), false);
  assert.equal(isScopeKeyForUser(":u1", "u1"), false);
  assert.equal(isScopeKeyForUser("u1", "u1"), false);
});

test("pruneTimedEntries keeps the most recently written entries up to max", () => {
  const kept = pruneTimedEntries({ a: { at: 1 }, b: { at: 5 }, c: { at: 3 }, d: { at: 9 } }, 2);
  assert.deepEqual(Object.keys(kept).sort(), ["b", "d"]);
});

test("forgetUserLocalStore sweeps canonical, legacy (including exact-userId settled-seen), and multi-user keys for userId without touching other users or device prefs", () => {
  // Canonical raft:u: keys
  writeUserLocalItem(userLocalStorageKey("u1", "feature-x", "s1"), "1");
  writeUserLocalItem(userLocalStorageKey("u10", "feature-x", "s1"), "keep-u10");

  // Legacy per-user keys (even when their owning modules were never imported)
  store.setItem("raft:beside-memory:v1:u1:s1", "{}");
  store.setItem("raft:beside-memory:v1:u10:s1", "keep");
  store.setItem("raft:artifact-recent:v1:u1:s1", "{}");
  store.setItem("raft:artifact-recent:v1:u2:s1", "keep");
  store.setItem("raft:agent-conversation-side:v1:u1:s1:a1", "private");
  store.setItem("raft:agent-conversation-side:v1:u2:s1:a1", "private");
  store.setItem("raft:artifacts:filters:v1:u1:s1", "{}");
  store.setItem("raft:artifacts:settled-seen:v1:u1", "{}");
  store.setItem("raft:artifacts:settled-seen:v1:u10", "keep");
  store.setItem("raft:root-conversation:v1:u1:s1", "c1");
  store.setItem("raft:search-history:s1:u1", "[]");
  store.setItem("raft:search-history:s1:u10", "[]");
  store.setItem("raft:search-state:s1:u1", "{}");
  store.setItem("raft:search-entity-usage:s1:u1", "{}");

  // Unscoped place memory + unrelated device preference
  store.setItem(`${PLACE_STORAGE_PREFIX}:acme`, JSON.stringify({ tab: "chat", places: {} }));
  store.setItem("slock:conversationWidth", "500");

  // Multi-user persisted Zustand stores
  useRecentConversationStore.getState().recordVisit("s1:u1", "ch-1", 10);
  useRecentConversationStore.getState().recordVisit("s1:u2", "ch-2", 20);
  useSearchEntityUsageStore.getState().recordOpen("s1:u1", "channel:ch-1", 10);
  useSearchEntityUsageStore.getState().recordOpen("s1:u2", "channel:ch-2", 20);

  const notified: string[] = [];
  const stopBad = onUserLocalStoreForgotten(() => { throw new Error("boom"); });
  const stop = onUserLocalStoreForgotten((userId) => notified.push(userId));
  try {
    forgetDrafts("u1");
  } finally {
    stopBad();
    stop();
  }

  assert.deepEqual(notified, ["u1"]);
  assert.equal(readUserLocalItem(userLocalStorageKey("u1", "feature-x", "s1")), null);
  assert.equal(readUserLocalItem(userLocalStorageKey("u10", "feature-x", "s1")), "keep-u10");

  // Every u1 legacy key and unscoped place memory is gone
  assert.equal(store.getItem("raft:beside-memory:v1:u1:s1"), null);
  assert.equal(store.getItem("raft:artifact-recent:v1:u1:s1"), null);
  assert.equal(store.getItem("raft:agent-conversation-side:v1:u1:s1:a1"), null);
  assert.equal(store.getItem("raft:artifacts:filters:v1:u1:s1"), null);
  assert.equal(store.getItem("raft:artifacts:settled-seen:v1:u1"), null);
  assert.equal(store.getItem("raft:root-conversation:v1:u1:s1"), null);
  assert.equal(store.getItem("raft:search-history:s1:u1"), null);
  assert.equal(store.getItem("raft:search-state:s1:u1"), null);
  assert.equal(store.getItem("raft:search-entity-usage:s1:u1"), null);
  assert.equal(store.getItem(`${PLACE_STORAGE_PREFIX}:acme`), null);

  // Other users' keys and device-wide layout width stay intact
  assert.equal(store.getItem("raft:beside-memory:v1:u10:s1"), "keep");
  assert.equal(store.getItem("raft:artifact-recent:v1:u2:s1"), "keep");
  assert.equal(store.getItem("raft:agent-conversation-side:v1:u2:s1:a1"), "private");
  assert.equal(store.getItem("raft:artifacts:settled-seen:v1:u10"), "keep");
  assert.equal(store.getItem("raft:search-history:s1:u10"), "[]");
  assert.equal(store.getItem("slock:conversationWidth"), "500");

  // Multi-user stores pruned u1 both in memory and in localStorage, preserving u2
  assert.deepEqual(Object.keys(useRecentConversationStore.getState().scopes), ["s1:u2"]);
  assert.deepEqual(Object.keys(useSearchEntityUsageStore.getState().scopes), ["s1:u2"]);
  const persistedRecent = JSON.parse(store.getItem("raft:recent-conversations-store:v1")!);
  assert.deepEqual(Object.keys(persistedRecent.state.scopes), ["s1:u2"]);
});

test("forgetUser preserves another tab's persisted scopes in localStorage and removes the key completely when the last scope is pruned", () => {
  // This tab only has u1 in memory, while another tab wrote u2 directly to localStorage.
  useRecentConversationStore.getState().recordVisit("s1:u1", "ch-1", 10);
  store.setItem(
    "raft:recent-conversations-store:v1",
    JSON.stringify({
      state: {
        scopes: {
          "s1:u1": { channelIds: ["ch-1"], lastTouchedAt: 10 },
          "s1:u2": { channelIds: ["ch-2"], lastTouchedAt: 20 },
        },
      },
      version: 0,
    }),
  );

  forgetUserLocalStore("u1");
  assert.deepEqual(Object.keys(useRecentConversationStore.getState().scopes), []);
  const afterU1 = JSON.parse(store.getItem("raft:recent-conversations-store:v1")!);
  assert.deepEqual(Object.keys(afterU1.state.scopes), ["s1:u2"]);

  // Direct forgetUser() when the last scope is removed deletes the key cleanly (no empty tombstone).
  useRecentConversationStore.getState().forgetUser("u2");
  assert.equal(store.getItem("raft:recent-conversations-store:v1"), null);

  store.broken = true;
  assert.doesNotThrow(() => forgetUserLocalStore("u1"));
  assert.equal(readUserLocalItem("k"), null);
  assert.equal(writeUserLocalItem("k", "v"), false);
});
