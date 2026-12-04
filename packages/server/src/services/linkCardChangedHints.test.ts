import assert from "node:assert/strict";
import { afterEach, beforeEach, vi } from "vitest";
import { asLinkCardObjectRef, type LinkCardObjectKeySha256 } from "@botiverse/raft-shared/src/appLinkPreview";
import {
  createLinkCardChangedCoalescer, createLinkCardChangedShaper, LINK_CARD_CHANGED_WINDOW_MS, parseLinkCardChangedBody,
  type LinkCardChangedApp, type LinkCardChangedSentCounts, type QueuedLinkCardNudge,
} from "./linkCardChangedHints";
import { createFixedWindowCounter } from "./fixedWindowRateLimit";
import {
  __setLinkCardReaderStoreForTests, __settleLinkCardReadersForTests, LINK_CARD_READERS_PER_OBJECT, LINK_CARD_READERS_WINDOW_MS, linkCardObjectKeySha256,
  memoryLinkCardReaderStore, type LinkCardReaderStore,
} from "./linkCardReaders";

// The parts of link_card.changed that need no database: the body, the
// coalescing window (fake timers over the memory store, which the Redis store
// mirrors), the reader store's window and cap, and the partial fan-out budget.
// The endpoint, the read and the sends: routes/linkCardChanged.api.test.ts.

const app: LinkCardChangedApp = { id: "11111111-1111-4111-8111-111111111111", key: "stamp", hints: () => {} };
const key = (ref: string) => linkCardObjectKeySha256(app.id, asLinkCardObjectRef(ref)!);
const bytes = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-11-20T10:00:00.000Z") });
  __setLinkCardReaderStoreForTests(null);
});
afterEach(async () => {
  await __settleLinkCardReadersForTests();
  __setLinkCardReaderStoreForTests(null);
  vi.useRealTimers();
});

function recordingSends() {
  const sends: { at: number; keys: string[]; trailing: boolean }[] = [];
  const start = Date.now();
  const send = async (_app: LinkCardChangedApp, objectKeys: LinkCardObjectKeySha256[], trailing: boolean) => { sends.push({ at: Date.now() - start, keys: [...objectKeys], trailing }); };
  return { sends, send };
}
const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await __settleLinkCardReadersForTests(); };

test("two changes 3 s apart: the first goes at once, exactly one more when the 5-second window ends, then nothing", async () => {
  const { sends, send } = recordingSends();
  const changed = createLinkCardChangedCoalescer({ send });
  await changed(app, [key("pr:1")]);
  assert.deepEqual(sends, [{ at: 0, keys: [key("pr:1")], trailing: false }]);
  await advance(3000);
  await changed(app, [key("pr:1")]);
  assert.equal(sends.length, 1, "inside the window: only marked");
  await advance(1999);
  assert.equal(sends.length, 1);
  await advance(1);
  assert.deepEqual(sends[1], { at: LINK_CARD_CHANGED_WINDOW_MS, keys: [key("pr:1")], trailing: true }, "the trailing one, when the window ends");
  await advance(60_000);
  assert.equal(sends.length, 2, "exactly one trailing send");
});

test("more changes in one window still send one trailing nudge; a lone change sends none; after the window a change goes at once", async () => {
  const { sends, send } = recordingSends();
  const changed = createLinkCardChangedCoalescer({ send });
  await changed(app, [key("pr:1"), key("pr:2")]);
  for (let repeat = 0; repeat < 3; repeat++) { await advance(500); await changed(app, [key("pr:1")]); }
  await advance(LINK_CARD_CHANGED_WINDOW_MS);
  assert.deepEqual(sends.map((send) => [send.keys, send.trailing]), [[[key("pr:1"), key("pr:2")], false], [[key("pr:1")], true]], "pr:2 changed once: no trailing nudge");
  await changed(app, [key("pr:1")]);
  assert.deepEqual(sends.at(-1), { at: 1500 + LINK_CARD_CHANGED_WINDOW_MS, keys: [key("pr:1")], trailing: false }, "a new window, sent at once");
  await advance(LINK_CARD_CHANGED_WINDOW_MS);
  assert.equal(sends.length, 3, "and nothing more without another change");
});

test("across replicas: the window lives in the store, so a change another replica takes inside it is sent once, by the opener", async () => {
  const opener = recordingSends();
  const other = recordingSends();
  const a = createLinkCardChangedCoalescer({ send: opener.send });
  const b = createLinkCardChangedCoalescer({ send: other.send });
  await a(app, [key("pr:1")]);
  await advance(3000);
  await b(app, [key("pr:1")]);
  await advance(2000);
  assert.deepEqual(opener.sends.map((send) => send.trailing), [false, true]);
  assert.deepEqual(other.sends, []);
});

test("an opener that dies holding the window: its trailing nudge is lost, and the window frees itself 2 s after it should have closed", async () => {
  const { sends, send } = recordingSends();
  const changed = createLinkCardChangedCoalescer({ send, schedule: () => {} });  // its close never runs
  await changed(app, [key("pr:1")]);
  await advance(3000);
  await changed(app, [key("pr:1")]);
  await advance(LINK_CARD_CHANGED_WINDOW_MS + 1999 - 3000);
  await changed(app, [key("pr:1")]);
  assert.equal(sends.length, 1, "still inside the stale window");
  await advance(1);
  await changed(app, [key("pr:1")]);
  assert.deepEqual(sends.map((send) => send.trailing), [false, false], "a new window opens and sends at once");
});

test("a store failure while coalescing loses that call's nudges and is logged without the objects; it never throws", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const broken: LinkCardReaderStore = { ...memoryLinkCardReaderStore(), openOrMark: async () => { throw new Error("Redis is reconnecting"); } };
  __setLinkCardReaderStoreForTests(broken);
  const { sends, send } = recordingSends();
  await createLinkCardChangedCoalescer({ send })(app, [key("pr:1")]);
  assert.deepEqual(sends, []);
  const logged = JSON.stringify(warn.mock.calls);
  assert.match(logged, /change window failed/);
  assert.match(logged, /"app_key":"stamp"/);
  assert.ok(!logged.includes(key("pr:1")) && !logged.includes("pr:1"));
  warn.mockRestore();
});

test("the reader store keeps reads of the last 24 hours, at most 1,000 an object, dropping the oldest", async () => {
  const store = memoryLinkCardReaderStore();
  const object = key("pr:1");
  const now = Date.now();
  await store.record([object], "old", now - LINK_CARD_READERS_WINDOW_MS);
  await store.record([object], "recent", now - 1000);
  assert.deepEqual(await store.readers([object], now - LINK_CARD_READERS_WINDOW_MS), [["recent"]], "a read 24 hours ago no longer counts");
  for (let i = 0; i < LINK_CARD_READERS_PER_OBJECT; i++) await store.record([object], `reader-${i}`, now + i);
  const readers = (await store.readers([object], now - LINK_CARD_READERS_WINDOW_MS))[0]!;
  assert.equal(readers.length, LINK_CARD_READERS_PER_OBJECT);
  assert.ok(!readers.includes("recent"), "the oldest went first");
  await store.record([object], "reader-0", now + 5000);
  assert.equal((await store.readers([object], now + 4999))[0]![0], "reader-0", "a new read refreshes the reader");
});

test("the fan-out budget grants part of a batch, and nothing once spent", async () => {
  const counter = createFixedWindowCounter();
  assert.equal(await counter.grant("app", 10, 60, 7), 7);
  assert.equal(await counter.grant("app", 10, 60, 7), 3, "only what is left");
  assert.equal(await counter.grant("app", 10, 60, 1), 0);
  await vi.advanceTimersByTimeAsync(60_000);
  assert.equal(await counter.grant("app", 10, 60, 4), 4, "a new minute");
});

test("the body: strict JSON, only objects, 1-50 object_refs; repeats merged; errors name the field and never echo it", () => {
  assert.deepEqual(parseLinkCardChangedBody(bytes({ objects: ["pr:1", "request:req_abc", "pr:1"] })), { objects: ["pr:1", "request:req_abc"] });
  assert.ok("objects" in parseLinkCardChangedBody(bytes({ objects: ["x".repeat(200), " ~"] })));
  const refusals: [unknown, RegExp][] = [
    [{ objects: [] }, /^objects must be/], [{ objects: Array(51).fill("a") }, /^objects must be/], [{ objects: null }, /^objects must be/],
    [{ objects: ["ok", "\u0007bell"] }, /^objects\[1\]/], [{ objects: ["ok", { ref: 1 }] }, /^objects\[1\]/],
    [{ objects: ["a"], extra: 1 }, /^Only the field objects/], ["[1]", /strict JSON/], ['{"objects":["a"],"objects":["a"]}', /strict JSON/],
  ];
  for (const [body, error] of refusals) {
    const parsed = parseLinkCardChangedBody(bytes(body));
    assert.ok("error" in parsed, JSON.stringify(body));
    assert.match(parsed.error, error);
    assert.ok(!parsed.error.includes("bell"));
  }
  assert.ok("error" in parseLinkCardChangedBody({ objects: ["a"] }), "only raw bytes");
  assert.ok("error" in parseLinkCardChangedBody(new Uint8Array([0x7b, 0xff, 0x7d])), "invalid UTF-8");
});

const readerOf = (n: number) => ({
  viewerId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  serverId: "22222222-2222-4222-8222-222222222222",
});

test("budget full on trailing change: coalescer + shaper queues (reader, object), dedupes repeats, and delivers trailing once the budget refreshes", async () => {
  const counter = createFixedWindowCounter();
  const limit = 1;
  const delivered: { at: number; pairs: string[] }[] = [];
  const start = Date.now();
  const shaper = createLinkCardChangedShaper({
    grant: (appId, count) => counter.grantWithReset(appId, limit, 60, count, Date.now()),
    isEligible: async () => true,
    deliver: async (_app, batch) => {
      delivered.push({ at: Date.now() - start, pairs: batch.map((b) => `${b.reader.viewerId}:${b.objectKey}`) });
      return { not_member: 0, flag_off: 0, sent: batch.length };
    },
    maxPerWindow: limit,
  });
  const r1 = readerOf(1);
  const pr1 = key("pr:1");
  const changed = createLinkCardChangedCoalescer({
    send: async (a, objectKeys, trailing) => {
      await shaper.dispatch(a, objectKeys.map((objectKey) => ({ reader: r1, objectKey })), objectKeys.length, trailing);
    },
  });

  // t=0: leading change consumes the last unit of minute 1 and sends immediately.
  await changed(app, [pr1]);
  assert.deepEqual(delivered, [{ at: 0, pairs: [`${r1.viewerId}:${pr1}`] }]);

  // t=2s: trailing change inside the 5s window marks dirty; at t=5s budget is 0 so it queues.
  await advance(2_000);
  await changed(app, [pr1]);
  await advance(3_000);
  assert.equal(delivered.length, 1, "budget is exhausted at t=5s");
  assert.equal(shaper.queuedCount(app.id), 1, "trailing change queued instead of dropped");

  // t=12s: another change to the same (reader, object) merges into the queued entry.
  await advance(7_000);
  await changed(app, [pr1]);
  assert.equal(shaper.queuedCount(app.id), 1, "deduplicated by (reader, object)");

  // Just before minute 1 expires (t=59.999s): still waiting; at t=60s: trailing delivered once.
  await advance(47_999);
  assert.equal(delivered.length, 1);
  await advance(1);
  assert.deepEqual(delivered[1], { at: 60_000, pairs: [`${r1.viewerId}:${pr1}`] }, "trailing delivered as soon as budget refreshes");
  assert.equal(shaper.queuedCount(app.id), 0);

  // No duplicate sends afterwards.
  await advance(120_000);
  assert.equal(delivered.length, 2);
  shaper.clear();
});

test("shaper deduplicates (reader, object) and drains multi-minute backlogs in FIFO order without dropping", async () => {
  const counter = createFixedWindowCounter();
  const limit = 3;
  const batches: string[][] = [];
  const shaper = createLinkCardChangedShaper({
    grant: (appId, count) => counter.grantWithReset(appId, limit, 60, count, Date.now()),
    isEligible: async () => true,
    deliver: async (_app, batch) => {
      batches.push(batch.map((b) => `${b.reader.viewerId.slice(-1)}:${b.objectKey === key("pr:1") ? "pr:1" : "pr:2"}`));
      return { not_member: 0, flag_off: 0, sent: batch.length };
    },
    maxPerWindow: limit,
  });

  const pr1 = key("pr:1");
  const pr2 = key("pr:2");
  const batch1: QueuedLinkCardNudge[] = [1, 2, 3, 4, 5].map((n) => ({ reader: readerOf(n), objectKey: pr1 }));
  await shaper.dispatch(app, batch1, 1, false);
  assert.deepEqual(batches, [["1:pr:1", "2:pr:1", "3:pr:1"]]);
  assert.equal(shaper.queuedCount(app.id), 2, "readers 4 and 5 queued");

  // Repeat of queued pairs (4:pr:1, 5:pr:1) plus two new pairs (6:pr:1, 4:pr:2): only 2 new entries added.
  await advance(10_000);
  await shaper.dispatch(app, [
    { reader: readerOf(4), objectKey: pr1 },
    { reader: readerOf(5), objectKey: pr1 },
    { reader: readerOf(6), objectKey: pr1 },
    { reader: readerOf(4), objectKey: pr2 },
  ], 2, false);
  assert.equal(shaper.queuedCount(app.id), 4, "4:pr:1 and 5:pr:1 deduplicated; 6:pr:1 and 4:pr:2 appended");

  // Minute 2 (t=60s): drains first 3 queued in FIFO order.
  await advance(50_000);
  assert.deepEqual(batches, [
    ["1:pr:1", "2:pr:1", "3:pr:1"],
    ["4:pr:1", "5:pr:1", "6:pr:1"],
  ]);
  assert.equal(shaper.queuedCount(app.id), 1, "4:pr:2 waits for minute 3");

  // Minute 3 (t=120s): drains final pair.
  await advance(60_000);
  assert.deepEqual(batches, [
    ["1:pr:1", "2:pr:1", "3:pr:1"],
    ["4:pr:1", "5:pr:1", "6:pr:1"],
    ["4:pr:2"],
  ]);
  assert.equal(shaper.queuedCount(app.id), 0);
  shaper.clear();
});

test("shaper clears the queue without emitting if the App becomes ineligible before budget refresh", async () => {
  const counter = createFixedWindowCounter();
  let eligible = true;
  const sentCounts: LinkCardChangedSentCounts[] = [];
  let deliveries = 0;
  const shaper = createLinkCardChangedShaper({
    grant: (appId, count) => counter.grantWithReset(appId, 1, 60, count, Date.now()),
    isEligible: async () => eligible,
    deliver: async (_app, batch) => {
      deliveries += batch.length;
      return { not_member: 0, flag_off: 0, sent: batch.length };
    },
    maxPerWindow: 1,
    onSent: (_app, counts) => sentCounts.push(counts),
  });

  await shaper.dispatch(app, [{ reader: readerOf(1), objectKey: key("pr:1") }, { reader: readerOf(2), objectKey: key("pr:1") }], 1, false);
  assert.equal(deliveries, 1);
  assert.equal(shaper.queuedCount(app.id), 1);

  eligible = false;
  await advance(60_000);
  assert.equal(deliveries, 1, "no delivery after becoming ineligible");
  assert.equal(shaper.queuedCount(app.id), 0, "queue cleared");
  assert.deepEqual(sentCounts.at(-1), { objects: 1, trailing: true, ineligible: true, readers: 1, over_cap: 0, not_member: 0, flag_off: 0, sent: 0 });
  shaper.clear();
});

test("items arriving mid-drain when the fresh window still has budget drain immediately instead of waiting another minute", async () => {
  const counter = createFixedWindowCounter();
  const limit = 5;
  const batches: number[][] = [];
  let resolveSecondDeliver!: () => void;
  const secondDeliverPromise = new Promise<void>((resolve) => { resolveSecondDeliver = resolve; });
  let secondDeliverStarted = false;
  let call = 0;
  const shaper = createLinkCardChangedShaper({
    grant: (appId, count) => counter.grantWithReset(appId, limit, 60, count, Date.now()),
    isEligible: async () => true,
    deliver: async (_app, batch) => {
      call += 1;
      if (call === 2) {
        secondDeliverStarted = true;
        await secondDeliverPromise;
      }
      batches.push(batch.map((b) => Number(b.reader.viewerId.slice(-1))));
      return { not_member: 0, flag_off: 0, sent: batch.length };
    },
    maxPerWindow: limit,
  });

  const pr1 = key("pr:1");
  try {
    await shaper.dispatch(app, [1, 2, 3, 4, 5, 6].map((n) => ({ reader: readerOf(n), objectKey: pr1 })), 1, false);
    assert.deepEqual(batches, [[1, 2, 3, 4, 5]]);

    // Advance to minute 2: drain starts for reader 6 (1 of 5 units used; 4 units remain in minute 2).
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(secondDeliverStarted, true, "drain for reader 6 is in flight");
    // Reader 7 arrives while drain is mid-deliver.
    await shaper.dispatch(app, [{ reader: readerOf(7), objectKey: pr1 }], 1, false);
    resolveSecondDeliver();
    await __settleLinkCardReadersForTests();
    await advance(0);
    assert.deepEqual(batches, [[1, 2, 3, 4, 5], [6], [7]], "reader 7 drained immediately within minute 2's remaining budget");
    assert.equal(shaper.queuedCount(app.id), 0);
  } finally {
    resolveSecondDeliver();
    shaper.clear();
  }
});

test("safety ceiling bounds runaway queue growth while keeping already-queued pairs deduped and delivering them on refresh", async () => {
  const counter = createFixedWindowCounter();
  const overflows: [number, number][] = [];
  const delivered: number[] = [];
  const shaper = createLinkCardChangedShaper({
    grant: (appId, count) => counter.grantWithReset(appId, 1, 60, count, Date.now()),
    isEligible: async () => true,
    deliver: async (_app, batch) => {
      delivered.push(...batch.map((b) => Number(b.reader.viewerId.slice(-1))));
      return { not_member: 0, flag_off: 0, sent: batch.length };
    },
    maxPerWindow: 1,
    maxQueuedPerApp: 2,
    onOverflow: (_app, dropped, queued) => overflows.push([dropped, queued]),
  });

  const pr1 = key("pr:1");
  // Reader 1 sent; readers 2 & 3 fill the cap (2); reader 4 overflows.
  await shaper.dispatch(app, [1, 2, 3, 4].map((n) => ({ reader: readerOf(n), objectKey: pr1 })), 1, false);
  assert.deepEqual(delivered, [1]);
  assert.equal(shaper.queuedCount(app.id), 2);
  assert.deepEqual(overflows, [[1, 2]]);

  // Repeating already-queued reader 2 causes no overflow.
  await shaper.dispatch(app, [{ reader: readerOf(2), objectKey: pr1 }], 1, false);
  assert.deepEqual(overflows, [[1, 2]]);

  // Draining delivers queued readers 2 and 3 over minutes 2 and 3.
  await advance(60_000);
  await advance(60_000);
  assert.deepEqual(delivered, [1, 2, 3]);
  assert.equal(shaper.queuedCount(app.id), 0);
  shaper.clear();
});

test("a transient deliver error on drain re-queues the batch so it is retried instead of dropped", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const counter = createFixedWindowCounter();
  let failOnce = true;
  const delivered: number[] = [];
  const shaper = createLinkCardChangedShaper({
    grant: (appId, count) => counter.grantWithReset(appId, 1, 60, count, Date.now()),
    isEligible: async () => true,
    deliver: async (_app, batch) => {
      if (batch[0]!.reader.viewerId === readerOf(2).viewerId && failOnce) {
        failOnce = false;
        throw new Error("transient db error");
      }
      delivered.push(...batch.map((b) => Number(b.reader.viewerId.slice(-1))));
      return { not_member: 0, flag_off: 0, sent: batch.length };
    },
    maxPerWindow: 1,
  });

  await shaper.dispatch(app, [{ reader: readerOf(1), objectKey: key("pr:1") }, { reader: readerOf(2), objectKey: key("pr:1") }], 1, false);
  assert.deepEqual(delivered, [1]);

  // First drain fails during deliver -> reader 2 is re-queued.
  await advance(60_000);
  assert.deepEqual(delivered, [1]);
  assert.equal(shaper.queuedCount(app.id), 1);

  // Next window succeeds -> reader 2 delivered.
  await advance(60_000);
  assert.deepEqual(delivered, [1, 2]);
  assert.equal(shaper.queuedCount(app.id), 0);
  warn.mockRestore();
  shaper.clear();
});

test("concurrent dispatches exhausting budget together, multi-replica zero-grant contention on drain, and distinct servers per viewer all deliver cleanly", async () => {
  const counter = createFixedWindowCounter();
  const limit = 2;
  const delivered: string[] = [];
  const shaper = createLinkCardChangedShaper({
    grant: (appId, count) => counter.grantWithReset(appId, limit, 60, count, Date.now()),
    isEligible: async () => true,
    deliver: async (_app, batch) => {
      delivered.push(...batch.map((b) => `${b.reader.viewerId.slice(-1)}@${b.reader.serverId.slice(-1)}`));
      return { not_member: 0, flag_off: 0, sent: batch.length };
    },
    maxPerWindow: limit,
  });

  const pr1 = key("pr:1");
  const r1ServerA = { viewerId: readerOf(1).viewerId, serverId: "22222222-2222-4222-8222-222222222221" };
  const r1ServerB = { viewerId: readerOf(1).viewerId, serverId: "22222222-2222-4222-8222-222222222222" };
  const r2ServerA = { viewerId: readerOf(2).viewerId, serverId: "22222222-2222-4222-8222-222222222221" };

  // Two concurrent dispatches race when queue is initially empty; same viewer on two servers stays distinct.
  await Promise.all([
    shaper.dispatch(app, [{ reader: r1ServerA, objectKey: pr1 }, { reader: r1ServerB, objectKey: pr1 }], 1, false),
    shaper.dispatch(app, [{ reader: r2ServerA, objectKey: pr1 }], 1, false),
  ]);
  assert.equal(delivered.length, 2, "two units granted across concurrent dispatches");
  assert.equal(shaper.queuedCount(app.id), 1, "remaining pair queued");

  // Simulate another replica exhausting minute 2's budget right before our drain timer fires.
  await advance(59_999);
  await counter.grantWithReset(app.id, limit, 60, limit, Date.now() + 1);
  await advance(1);
  assert.equal(delivered.length, 2, "0 units left in minute 2 -> re-armed without dropping");
  assert.equal(shaper.queuedCount(app.id), 1);

  // Minute 3 refreshes -> queued pair delivers.
  await advance(60_000);
  assert.equal(shaper.queuedCount(app.id), 0);
  assert.deepEqual(delivered.sort(), ["1@1", "1@2", "2@1"]);
  shaper.clear();
});
