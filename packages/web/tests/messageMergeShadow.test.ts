// Sync Core 1B (#raft-architecture:#61): the shadow compare of mergeIncomingMessage
// with mobile's Kotlin merge. How a web message maps onto the lattice's input,
// a few merges both sides agree on, a known divergence, and that the shadow
// never changes the merge, stays off (nothing loaded) with the flag off, and
// turns itself off when the compare module fails to load.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import type { Message } from "../src/store/messageStore";
import { mergeIncomingMessage } from "../src/store/messageStore";
import { compareMessageMerge, incomingShapeOf, toLatticeSnapshot } from "../src/store/messageMergeShadowCompare";
import {
  MAX_EVENTS,
  MAX_PENDING,
  MAX_PER_SIGNATURE,
  MESSAGE_MERGE_SHADOW_EVENT,
  __flushMessageMergeShadowForTest,
  __setMessageMergeShadowForTest,
  shadowMessageMerge,
} from "../src/store/messageMergeShadow";

type Sent = { name: string; attrs: Record<string, unknown> };

function message(overrides: Partial<Message> & Record<string, unknown> = {}): Message {
  return {
    id: "m1",
    channelId: "ch1",
    seq: 42,
    senderType: "user",
    senderId: "u1",
    content: "hello",
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as Message;
}

function capture(): { events: Sent[]; emitter: (name: string, attrs?: Record<string, unknown>) => void } {
  const events: Sent[] = [];
  return { events, emitter: (name, attrs = {}) => events.push({ name, attrs }) };
}

afterEach(() => {
  __setMessageMergeShadowForTest({ enabled: () => false });
  vi.unstubAllGlobals();
});

/** The results themselves, without the page's `active` and `summary`. */
const ordinary = (events: Sent[]) => events.filter((event) => event.attrs.outcome !== "active" && event.attrs.outcome !== "summary");

function fakePage() {
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = new EventTarget();
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", win);
  return {
    hide() {
      page.visibilityState = "hidden";
      page.dispatchEvent(new Event("visibilitychange"));
    },
    show() {
      page.visibilityState = "visible";
      page.dispatchEvent(new Event("visibilitychange"));
    },
    close: () => win.dispatchEvent(new Event("pagehide")),
  };
}

test("a web message maps onto the lattice input: bigint seq, decimal revisions, absent keys stay absent", () => {
  const stored = message({
    seq: 9_007_199_254_740_991,
    bodyRevision: 7,
    editedAt: "2026-12-02T00:00:00.000Z",
    threadId: "th1",
    delegatedBy: { id: "agent-1", name: "Helper", avatarUrl: null, deleted: false },
    reactions: [],
    commentRef: null,
    actionMetadata: { kind: "action-card", state: "executed", confirmationVersion: 2 },
  });
  const snapshot = toLatticeSnapshot(stored, "canonical_full");
  assert.equal(snapshot.seq, 9_007_199_254_740_991n);
  assert.equal(snapshot.bodyRevision, "7");
  assert.equal(snapshot.cardRevision, null, "an action card carries no message-card revision");
  assert.equal(snapshot.actionCardState, "executed");
  assert.equal(snapshot.actionCardConfirmationVersion, 2);
  assert.equal(snapshot.authorId, "u1");
  assert.equal(snapshot.threadId, "th1");
  assert.equal(snapshot.delegatedBy, "agent-1");
  assert.equal(snapshot.hasReactions, true, "an empty list is still a list the copy carries");
  assert.equal(snapshot.hasCommentRef, false, "carried as null");
  assert.equal(snapshot.hasAttachments, undefined, "not carried");
  assert.equal(snapshot.completeness, "canonical_full");

  const partial = toLatticeSnapshot({ id: "m1", channelId: "ch1", reactions: [] }, "partial_realtime");
  assert.equal(partial.content, undefined);
  assert.equal(partial.seq, undefined);
  assert.equal(partial.bodyRevision, undefined);
  assert.equal(partial.actionCardState, undefined);
  assert.equal(partial.completeness, "partial_realtime");

  const cardMessage = toLatticeSnapshot(message({ actionMetadata: { kind: "message-card", revision: 3, card: {} } }), "canonical_full");
  assert.equal(cardMessage.cardRevision, "3");
  assert.equal(cardMessage.actionCardState, null);
});

test("a copy with body, time and author is full; anything less is partial", () => {
  assert.equal(incomingShapeOf(message()), "full");
  assert.equal(incomingShapeOf({ id: "m1", channelId: "ch1", reactions: [] }), "partial");
});

test("both merges agree on an identical copy", () => {
  const stored = message();
  const incoming = message();
  const result = compareMessageMerge(stored, incoming, mergeIncomingMessage(stored, incoming));
  assert.equal(result.outcome, "match", JSON.stringify(result));
});

test("both merges keep the stored body against an older body revision", () => {
  const stored = message({ content: "third", bodyRevision: "3" });
  const incoming = message({ content: "second", bodyRevision: "2" });
  const merged = mergeIncomingMessage(stored, incoming);
  assert.equal(merged, stored);
  const result = compareMessageMerge(stored, incoming, merged);
  assert.equal(result.outcome, "match", JSON.stringify(result));
});

test("both merges take a newer body revision", () => {
  const stored = message({ content: "third", bodyRevision: "3" });
  const incoming = message({ content: "fourth", bodyRevision: "4" });
  const result = compareMessageMerge(stored, incoming, mergeIncomingMessage(stored, incoming));
  assert.equal(result.outcome, "match", JSON.stringify(result));
});

test("both merges keep a terminal action card from regressing", () => {
  const stored = message({ actionMetadata: { kind: "action-card", state: "executed" } });
  const incoming = message({ actionMetadata: { kind: "action-card", state: "prepared" } });
  const merged = mergeIncomingMessage(stored, incoming);
  assert.equal((merged.actionMetadata as { state: string }).state, "executed");
  const result = compareMessageMerge(stored, incoming, merged);
  assert.equal(result.outcome, "match", JSON.stringify(result));
});

test("both merges take a reopened action card whose confirmation version is higher (#triage:#831)", () => {
  // The reopen rewrites the carrier, so its copy is newer (updatedAt) as well as of a higher version.
  const stored = message({ updatedAt: "2026-12-01T00:00:01.000Z", actionMetadata: { kind: "action-card", state: "executed", confirmationVersion: 1, result: { kind: "agent-call-approval", status: "unavailable" } } });
  const incoming = message({ updatedAt: "2026-12-01T00:00:02.000Z", actionMetadata: { kind: "action-card", state: "prepared", confirmationVersion: 2, result: null } });
  const merged = mergeIncomingMessage(stored, incoming);
  assert.equal((merged.actionMetadata as { state: string }).state, "prepared");
  assert.equal((merged.actionMetadata as { confirmationVersion: number }).confirmationVersion, 2);
  const result = compareMessageMerge(stored, incoming, merged);
  assert.equal(result.outcome, "match", JSON.stringify(result));
});

test("both merges keep a terminal action card when the open copy's confirmation version is not higher", () => {
  for (const [heldVersion, incomingVersion] of [[2, 2], [2, 1], [undefined, 2], [2, undefined]] as const) {
    const stored = message({ actionMetadata: { kind: "action-card", state: "executed", confirmationVersion: heldVersion } });
    const incoming = message({ actionMetadata: { kind: "action-card", state: "prepared", confirmationVersion: incomingVersion } });
    const merged = mergeIncomingMessage(stored, incoming);
    assert.equal((merged.actionMetadata as { state: string }).state, "executed", `held ${heldVersion}, incoming ${incomingVersion}`);
    const result = compareMessageMerge(stored, incoming, merged);
    assert.equal(result.outcome, "match", JSON.stringify(result));
  }
});

test("both merges refuse an older card revision and keep the card", () => {
  const stored = message({ actionMetadata: { kind: "message-card", revision: 3, card: { title: "new" } } });
  const incoming = message({ actionMetadata: { kind: "message-card", revision: 2, card: { title: "old" } } });
  const merged = mergeIncomingMessage(stored, incoming);
  assert.equal(merged, stored);
  const result = compareMessageMerge(stored, incoming, merged);
  assert.equal(result.outcome, "match", JSON.stringify(result));
});

test("a refetched copy of the same action card is the same card, not a replaced one", () => {
  const stored = message({ actionMetadata: { kind: "action-card", state: "executed" } });
  const incoming = message({ actionMetadata: { kind: "action-card", state: "executed" } });
  const result = compareMessageMerge(stored, incoming, mergeIncomingMessage(stored, incoming));
  assert.equal(result.outcome, "match", JSON.stringify(result));
});

test("a refetched message card of the same revision is the same card (the lattice takes the incoming one, of the same value)", () => {
  const card = { kind: "message-card", card: { title: "t" }, revision: 1 };
  const stored = message({ bodyRevision: "1", updatedAt: "2026-12-01T00:00:01.000Z", actionMetadata: card });
  const incoming = message({ bodyRevision: "1", updatedAt: "2026-12-01T00:00:01.000Z", actionMetadata: { ...card } });
  const result = compareMessageMerge(stored, incoming, mergeIncomingMessage(stored, incoming));
  assert.equal(result.outcome, "match", JSON.stringify(result));
});

test("new words drop the stored resolvedQuotes even when the copy leaves the key out; the same words keep them (#61)", () => {
  const quotes = { "0": { id: "q", content: "old quote" } } as unknown as Message["resolvedQuotes"];
  const stored = message({ bodyRevision: "1", updatedAt: "2026-12-01T00:00:01.000Z", resolvedQuotes: quotes });
  const edited = message({ bodyRevision: "1", updatedAt: "2026-12-01T00:00:02.000Z", content: "hello, edited" });
  const merged = mergeIncomingMessage(stored, edited);
  assert.equal(merged.content, "hello, edited");
  assert.ok(!("resolvedQuotes" in merged), "the old map is gone, so the fresh answer shows");
  assert.equal(compareMessageMerge(stored, edited, merged).outcome, "match");

  const editedNull = message({ bodyRevision: "1", updatedAt: "2026-12-01T00:00:02.000Z", content: "hello, edited", resolvedQuotes: null } as never);
  const mergedNull = mergeIncomingMessage(stored, editedNull);
  assert.equal(mergedNull.resolvedQuotes ?? null, null, "an explicit null clears them too");
  assert.equal(compareMessageMerge(stored, editedNull, mergedNull).outcome, "match");

  const fresh = { "0": { id: "q2", content: "new quote" } } as unknown as Message["resolvedQuotes"];
  const editedFresh = message({ bodyRevision: "1", updatedAt: "2026-12-01T00:00:02.000Z", content: "hello, edited", resolvedQuotes: fresh });
  assert.equal(mergeIncomingMessage(stored, editedFresh).resolvedQuotes, fresh, "a copy with its own map brings it");

  const same = message({ bodyRevision: "1", updatedAt: "2026-12-01T00:00:02.000Z" });
  assert.equal(mergeIncomingMessage(stored, same).resolvedQuotes, quotes, "a copy without them keeps them for the same words");
});

test("metadata that is no card is not compared as one", () => {
  assert.equal(toLatticeSnapshot(message({ actionMetadata: { kind: "link-preview" } }), "canonical_full").hasActionCard, false);
  const stored = message({ actionMetadata: { kind: "link-preview", url: "a" } });
  const incoming = message({ actionMetadata: { kind: "link-preview", url: "a" } });
  const result = compareMessageMerge(stored, incoming, mergeIncomingMessage(stored, incoming));
  assert.ok(result.outcome !== "diverged" || !result.diffFields.includes("action_card_preserved"), JSON.stringify(result));
});

test("only the compare module imports the package (it must stay out of the first download)", () => {
  const root = join(__dirname, "../src");
  const importers: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.tsx?$/.test(entry.name) && /["']@botiverse\/raft-message-sync-core(?:\/[^"']*)?["']/.test(readFileSync(path, "utf8"))) {
        importers.push(relative(root, path));
      }
    }
  };
  walk(root);
  assert.deepEqual(importers, ["store/messageMergeShadowCompare.ts"]);
});

test("once the page's events are spent, merges are no longer queued", async () => {
  let loads = 0;
  const { events, emitter } = capture();
  __setMessageMergeShadowForTest({
    enabled: () => true,
    emitter,
    random: () => 0,
    loader: async () => {
      loads += 1;
      return import("../src/store/messageMergeShadowCompare");
    },
  });
  const stored = message();
  for (let round = 0; round < 8; round += 1) {
    for (let i = 0; i < MAX_PENDING; i += 1) shadowMessageMerge(stored, message(), stored);
    await __flushMessageMergeShadowForTest();
  }
  assert.equal(ordinary(events).length, MAX_EVENTS - 2);
  assert.equal(events.length, MAX_EVENTS - 1, "plus `active`; the last slot waits for `summary`");
  const compared = events.at(-1)?.attrs.compared_count;
  shadowMessageMerge(stored, message(), stored);
  await __flushMessageMergeShadowForTest();
  assert.equal(events.length, MAX_EVENTS - 1);
  assert.equal(loads, 1);
  assert.ok(typeof compared === "number" && compared <= 8 * MAX_PENDING);
});

test("a known divergence: an unversioned copy with other content", () => {
  // The web takes the new text; the lattice is version-first and keeps the stored body.
  const stored = message({ content: "hello" });
  const incoming = message({ content: "hello again" });
  const merged = mergeIncomingMessage(stored, incoming);
  assert.equal(merged.content, "hello again");
  const result = compareMessageMerge(stored, incoming, merged);
  assert.equal(result.outcome, "diverged");
  assert.ok(result.outcome === "diverged" && result.diffFields.includes("content"), JSON.stringify(result));
});

test("the shadow returns the merge unchanged and, with the flag off, loads nothing", async () => {
  let loads = 0;
  const { events, emitter } = capture();
  __setMessageMergeShadowForTest({
    enabled: () => false,
    emitter,
    loader: async () => {
      loads += 1;
      return import("../src/store/messageMergeShadowCompare");
    },
  });
  const stored = message();
  const incoming = message({ content: "hello again" });
  const merged = mergeIncomingMessage(stored, incoming);
  assert.equal(merged.content, "hello again");
  await __flushMessageMergeShadowForTest();
  assert.equal(loads, 0);
  assert.deepEqual(events, []);
});

test("with the flag on, a divergence is reported without ids or content, capped per signature", async () => {
  const { events, emitter } = capture();
  __setMessageMergeShadowForTest({ enabled: () => true, emitter, random: () => 0.99 });
  const stored = message({ content: "secret body" });
  for (let i = 0; i < MAX_PER_SIGNATURE + 3; i += 1) {
    mergeIncomingMessage(stored, message({ content: `secret body ${i}` }));
    mergeIncomingMessage(stored, message());
  }
  await __flushMessageMergeShadowForTest();
  assert.equal(ordinary(events).length, MAX_PER_SIGNATURE, JSON.stringify(events));
  for (const event of ordinary(events)) {
    assert.equal(event.name, MESSAGE_MERGE_SHADOW_EVENT);
    assert.equal(event.attrs.outcome, "diverged");
    assert.match(String(event.attrs.diff_fields), /(^|,)content(,|$)/);
    const serialized = JSON.stringify(event.attrs);
    assert.ok(!serialized.includes("secret") && !serialized.includes("m1") && !serialized.includes("ch1") && !serialized.includes("u1"));
  }
  assert.deepEqual(ordinary(events).map((event) => event.attrs.signature_seen), [1, 2, 3, 4, 5]);
});

test("matches are sampled", async () => {
  const { events, emitter } = capture();
  __setMessageMergeShadowForTest({ enabled: () => true, emitter, random: () => 0 });
  const stored = message();
  mergeIncomingMessage(stored, message());
  await __flushMessageMergeShadowForTest();
  assert.equal(ordinary(events).length, 1);
  assert.equal(ordinary(events)[0]?.attrs.outcome, "match");
  assert.equal(ordinary(events)[0]?.attrs.sample_rate, 0.01);
});

test("a burst beyond the queue is dropped and counted", async () => {
  const { events, emitter } = capture();
  __setMessageMergeShadowForTest({ enabled: () => true, emitter, random: () => 0 });
  const stored = message();
  for (let i = 0; i < MAX_PENDING + 4; i += 1) shadowMessageMerge(stored, message(), stored);
  await __flushMessageMergeShadowForTest();
  assert.equal(events.at(-1)?.attrs.dropped_count, 4);
  assert.equal(events.at(-1)?.attrs.compared_count, MAX_PENDING);
});

test("a compare module that fails to load turns the shadow off, reported once", async () => {
  let loads = 0;
  const { events, emitter } = capture();
  __setMessageMergeShadowForTest({
    enabled: () => true,
    emitter,
    loader: async () => {
      loads += 1;
      throw new Error("chunk failed");
    },
  });
  const stored = message();
  const incoming = message({ content: "hello again" });
  assert.equal(mergeIncomingMessage(stored, incoming).content, "hello again");
  await __flushMessageMergeShadowForTest();
  mergeIncomingMessage(stored, incoming);
  await __flushMessageMergeShadowForTest();
  assert.equal(loads, 1);
  assert.deepEqual(events.map((event) => event.attrs.outcome), ["load_failed"]);
});

test("a flag read that throws never reaches the merge", () => {
  __setMessageMergeShadowForTest({
    enabled: () => {
      throw new Error("flag store broken");
    },
  });
  const stored = message();
  assert.equal(mergeIncomingMessage(stored, message({ content: "x" })).content, "x");
});

test("a page's first compare says `active` once, with matches unsampled", async () => {
  const page = fakePage();
  const { events, emitter } = capture();
  __setMessageMergeShadowForTest({ enabled: () => true, emitter, random: () => 0.99 });
  page.hide();
  page.show();
  assert.deepEqual(events, [], "nothing compared yet, nothing to say");
  const stored = message();
  mergeIncomingMessage(stored, message());
  await __flushMessageMergeShadowForTest();
  mergeIncomingMessage(stored, message());
  await __flushMessageMergeShadowForTest();
  assert.deepEqual(events.map((event) => event.attrs), [{ outcome: "active", sample_rate: 1, compared_count: 1, dropped_count: 0 }]);
});

test("hiding the page sends one `summary` counting every result, sampled or capped or not", async () => {
  const page = fakePage();
  const { events, emitter } = capture();
  const urgent = capture();
  __setMessageMergeShadowForTest({ enabled: () => true, emitter, summaryEmitter: urgent.emitter, random: () => 0.99 });
  const stored = message();
  for (let i = 0; i < 3; i += 1) mergeIncomingMessage(stored, message());
  for (let i = 0; i < MAX_PER_SIGNATURE + 2; i += 1) mergeIncomingMessage(stored, message({ content: `other ${i}` }));
  await __flushMessageMergeShadowForTest();
  page.hide();
  page.close();
  page.show();
  page.hide();
  assert.ok(events.every((event) => event.attrs.outcome !== "summary"), "not on the batch queue");
  assert.deepEqual(urgent.events.map((event) => event.attrs), [{
    outcome: "summary",
    sample_rate: 1,
    match_count: 3,
    diverged_count: MAX_PER_SIGNATURE + 2,
    error_count: 0,
    compared_count: MAX_PER_SIGNATURE + 5,
    dropped_count: 0,
  }]);
});

test("`summary` is still sent once the page's other events are spent, within MAX_EVENTS", async () => {
  const page = fakePage();
  const { events, emitter } = capture();
  __setMessageMergeShadowForTest({ enabled: () => true, emitter, random: () => 0 });
  const stored = message();
  for (let round = 0; round < 8; round += 1) {
    for (let i = 0; i < MAX_PENDING; i += 1) shadowMessageMerge(stored, message(), stored);
    await __flushMessageMergeShadowForTest();
  }
  page.close();
  assert.equal(events.length, MAX_EVENTS);
  assert.equal(events.at(-1)?.attrs.outcome, "summary");
});
