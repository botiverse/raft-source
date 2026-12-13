// Activity's "To answer" (#triage:#654; store/toAnswerStore.ts, store/activityFilterPreference.ts):
// a kept "To answer" choice reads as All while to_answer_list is off; the list is read
// from GET /actions/to-answer; `ended` marks a row, takes it out of the count at once and
// removes it after the linger; `opened` and reconnects re-read once per burst; a deadline
// ends a row with no event; an event for another server, or for a list never read, does nothing.
import assert from "node:assert/strict";
import type { ToAnswerItem, ToAnswerListResponse } from "@botiverse/raft-shared";
import { afterEach, beforeEach, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  responses: [] as Array<ToAnswerListResponse | Error>,
  calls: [] as Array<{ url: string; serverId: unknown }>,
  get: async (url: string, config?: { headers?: Record<string, unknown> }) => {
    fixture.calls.push({ url, serverId: config?.headers?.["X-Server-Id"] });
    const next = fixture.responses.shift() ?? { items: [], count: 0 };
    if (next instanceof Error) throw next;
    return { data: next };
  },
}));
vi.mock("../src/api/client", () => ({ default: fixture }));

import {
  ACTIVITY_FILTER_CHOICES,
  inboxStateForActivityFilter,
  parseActivityFilterChoice,
  shownActivityFilter,
  writeActivityFilterChoice,
} from "../src/store/activityFilterPreference";
import {
  TO_ANSWER_ENDED_LINGER_MS,
  TO_ANSWER_REFETCH_DEBOUNCE_MS,
  applyToAnswerChanged,
  loadToAnswer,
  parseToAnswerChanged,
  requestToAnswerRefetch,
  resetToAnswerStore,
  syncToAnswerChoice,
  useToAnswerStore,
} from "../src/store/toAnswerStore";
import { useServerStore } from "../src/store/serverStore";
import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";

class MemoryStorage {
  private readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
}
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: new MemoryStorage() });

const item = (messageId: string, overrides: Partial<ToAnswerItem> = {}): ToAnswerItem => ({
  messageId,
  kind: "question",
  addressee: "you",
  conversation: { id: "chan-1", type: "channel", name: "proj-mobile" },
  requester: { type: "agent", id: "agent-1", name: "Lagoon" },
  text: "Where should a push land?",
  moreQuestions: 0,
  createdAt: "2026-11-27T10:00:00.000Z",
  expiresAt: null,
  ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-11-27T10:05:00.000Z"));
  fixture.responses = [];
  fixture.calls = [];
  localStorage.clear();
  resetToAnswerStore();
  useServerStore.setState({ current: { id: "srv-1" } } as never);
});
afterEach(() => {
  vi.useRealTimers();
});

test("the choice: kept per server, shown only while the flag is on; the inbox keeps All under it", () => {
  assert.ok(ACTIVITY_FILTER_CHOICES.includes("toAnswer"));
  assert.equal(parseActivityFilterChoice("toAnswer"), "toAnswer");
  assert.deepEqual(inboxStateForActivityFilter("toAnswer"), { filter: "all", scope: null });
  writeActivityFilterChoice("srv-1", "toAnswer");
  assert.equal(syncToAnswerChoice("srv-1"), true);
  assert.equal(syncToAnswerChoice("srv-2"), false);
  // Flag off (or not read yet): the kept choice reads as the list under it, All.
  assert.equal(shownActivityFilter("all", true, false), "all");
  assert.equal(shownActivityFilter("all", true, true), "toAnswer");
  assert.equal(shownActivityFilter("mentions", false, true), "mentions");
  assert.equal(en["thread.filter.toAnswer"], "To answer");
  assert.equal(zhCn["thread.filter.toAnswer"], "待回答");
});

test("a read fills the list for its server; an event for another server or a list never read does nothing", async () => {
  applyToAnswerChanged({ serverId: "srv-1", messageId: "m1", change: "opened" });
  await vi.advanceTimersByTimeAsync(TO_ANSWER_REFETCH_DEBOUNCE_MS * 2);
  assert.equal(fixture.calls.length, 0, "never read: no fetch");

  fixture.responses.push({ items: [item("m2"), item("m1")], count: 2 });
  await loadToAnswer("srv-1");
  assert.deepEqual(fixture.calls, [{ url: "/actions/to-answer", serverId: "srv-1" }]);
  assert.deepEqual(useToAnswerStore.getState().items.map((row) => row.messageId), ["m2", "m1"]);
  assert.equal(useToAnswerStore.getState().count, 2);

  applyToAnswerChanged({ serverId: "srv-2", messageId: "m1", change: "ended", state: "executed", byName: "Andy" });
  assert.deepEqual(useToAnswerStore.getState().ended, {});
});

test("ended: the row says who answered, leaves the count at once, and the list after the linger", async () => {
  fixture.responses.push({ items: [item("m2"), item("m1")], count: 2 });
  await loadToAnswer("srv-1");
  const event = parseToAnswerChanged({ serverId: "srv-1", messageId: "m1", change: "ended", state: "executed", byUserId: "u-andy", byName: "AndyLok" });
  assert.ok(event);
  applyToAnswerChanged(event);
  assert.deepEqual(useToAnswerStore.getState().ended, { m1: { state: "executed", byName: "AndyLok" } });
  assert.equal(useToAnswerStore.getState().count, 1);
  assert.equal(useToAnswerStore.getState().items.length, 2, "still shown, saying how it ended");
  // The same event again changes nothing.
  applyToAnswerChanged(event);
  assert.equal(useToAnswerStore.getState().count, 1);
  await vi.advanceTimersByTimeAsync(TO_ANSWER_ENDED_LINGER_MS);
  assert.deepEqual(useToAnswerStore.getState().items.map((row) => row.messageId), ["m2"]);
  assert.deepEqual(useToAnswerStore.getState().ended, {});
  // A malformed event is dropped.
  assert.equal(parseToAnswerChanged({ serverId: "srv-1", messageId: "m2", change: "ended" }), null);
  assert.equal(parseToAnswerChanged(null), null);
});

test("opened and reconnects re-read once per burst", async () => {
  fixture.responses.push({ items: [item("m1")], count: 1 });
  await loadToAnswer("srv-1");
  fixture.responses.push({ items: [item("m3"), item("m1")], count: 2 });
  applyToAnswerChanged({ serverId: "srv-1", messageId: "m3", change: "opened" });
  applyToAnswerChanged({ serverId: "srv-1", messageId: "m4", change: "opened" });
  requestToAnswerRefetch("srv-1");
  await vi.advanceTimersByTimeAsync(TO_ANSWER_REFETCH_DEBOUNCE_MS);
  assert.equal(fixture.calls.length, 2);
  assert.deepEqual(useToAnswerStore.getState().items.map((row) => row.messageId), ["m3", "m1"]);
  assert.equal(useToAnswerStore.getState().count, 2);
});

test("a request card's deadline ends its row with no event (a question's never: soft expiry); a failed first read says so, a failed re-read keeps the rows", async () => {
  fixture.responses.push({ items: [item("m1", { kind: "request", expiresAt: "2026-11-27T10:06:00.000Z" }), item("m2"), item("m3", { kind: "question", expiresAt: "2026-11-27T10:06:00.000Z" })], count: 3 });
  await loadToAnswer("srv-1");
  await vi.advanceTimersByTimeAsync(60_000);
  assert.deepEqual(useToAnswerStore.getState().ended, { m1: { state: "expired" } });
  assert.equal(useToAnswerStore.getState().count, 2);

  fixture.responses.push(new Error("offline"));
  await loadToAnswer("srv-1");
  assert.equal(useToAnswerStore.getState().status, "loaded");
  assert.ok(useToAnswerStore.getState().items.some((row) => row.messageId === "m2"));

  resetToAnswerStore();
  fixture.responses.push(new Error("offline"));
  await loadToAnswer("srv-1");
  assert.equal(useToAnswerStore.getState().status, "failed");
});

test("the count is the server's (beyond the rows listed), less the rows ended since", async () => {
  fixture.responses.push({ items: [item("m2"), item("m1")], count: 250, capped: true });
  await loadToAnswer("srv-1");
  assert.equal(useToAnswerStore.getState().count, 250);
  applyToAnswerChanged({ serverId: "srv-1", messageId: "m1", change: "ended", state: "withdrawn" });
  assert.equal(useToAnswerStore.getState().count, 249);
});

test("a read started before a row ended does not bring it back after its linger", async () => {
  fixture.responses.push({ items: [item("m1"), item("m2")], count: 2 });
  await loadToAnswer("srv-1");
  // A slow re-read starts, then the card ends and lingers out before that read answers.
  let release: (value: { data: ToAnswerListResponse }) => void = () => {};
  const slow = new Promise<{ data: ToAnswerListResponse }>((resolve) => { release = resolve; });
  const realGet = fixture.get;
  fixture.get = async () => slow;
  const pending = loadToAnswer("srv-1");
  applyToAnswerChanged({ serverId: "srv-1", messageId: "m1", change: "ended", state: "executed", byName: "Andy" });
  await vi.advanceTimersByTimeAsync(TO_ANSWER_ENDED_LINGER_MS);
  assert.deepEqual(useToAnswerStore.getState().items.map((row) => row.messageId), ["m2"]);
  release({ data: { items: [item("m1"), item("m2")], count: 2 } });
  await pending;
  fixture.get = realGet;
  assert.deepEqual(useToAnswerStore.getState().items.map((row) => row.messageId), ["m2"]);
  assert.equal(useToAnswerStore.getState().count, 1);
  // A read started after the end takes the server's word again.
  fixture.responses.push({ items: [item("m2")], count: 1 });
  await loadToAnswer("srv-1");
  assert.deepEqual(useToAnswerStore.getState().items.map((row) => row.messageId), ["m2"]);
});

test("a list left behind on another server is not read again on reconnect", async () => {
  fixture.responses.push({ items: [item("m1")], count: 1 });
  await loadToAnswer("srv-1");
  useServerStore.setState({ current: { id: "srv-2" } } as never);
  requestToAnswerRefetch("srv-1");
  await vi.advanceTimersByTimeAsync(TO_ANSWER_REFETCH_DEBOUNCE_MS * 2);
  assert.equal(fixture.calls.length, 1);
});

test("the socket: `to-answer:changed` is bound with the list pings, and a reconnect re-reads the list", async () => {
  const { listChangedSocketBindings, requestListsAfterReconnect } = await import("../src/store/listChangedSocket");
  fixture.responses.push({ items: [item("m1")], count: 1 });
  await loadToAnswer("srv-1");
  const binding = listChangedSocketBindings().find((row) => row.event === "to-answer:changed");
  assert.ok(binding);
  binding.handler({ serverId: "srv-1", messageId: "m1", change: "ended", state: "withdrawn" });
  assert.deepEqual(useToAnswerStore.getState().ended, { m1: { state: "withdrawn" } });
  requestListsAfterReconnect("srv-1");
  await vi.advanceTimersByTimeAsync(TO_ANSWER_REFETCH_DEBOUNCE_MS);
  assert.equal(fixture.calls.length, 2);
});
