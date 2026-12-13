/** boot/cachedFirstPaint/rows: cached_diff's structural compare, the segment mapping, what a row keeps (#proj-desktop:#72). */
import assert from "node:assert/strict";
import {
  cachedAgeBucket,
  cachedDiff,
  displayRowOf,
  latestPageWindow,
  rowShapeOf,
  segmentFromMessageWindow,
} from "../src/boot/cachedFirstPaint/rows";
import type { CachedRowShape } from "../src/boot/cachedFirstPaint/rows";

function row(seq: number, extra: Partial<CachedRowShape> = {}): CachedRowShape {
  return { id: `m${seq}`, seq, revision: null, deletedAt: null, ...extra };
}
const page = (...seqs: number[]) => seqs.map((seq) => row(seq));

test("cached_diff: the same rows are same; new rows after the newest are appended, also when old ones fell off the page", () => {
  assert.equal(cachedDiff(page(1, 2, 3), page(1, 2, 3)), "same");
  assert.equal(cachedDiff([], []), "same");
  assert.equal(cachedDiff(page(1, 2, 3), page(1, 2, 3, 4)), "appended");
  assert.equal(cachedDiff([], page(1)), "appended");
  // A full page of 3: m1 fell off the bottom as m4 came in.
  assert.equal(cachedDiff(page(1, 2, 3), page(2, 3, 4)), "appended");
});

test("cached_diff: an edit (bodyRevision or editedAt), a delete (deletedAt), a removed or inserted row is changed", () => {
  assert.equal(cachedDiff(page(1, 2, 3), [row(1), row(2, { revision: "2" }), row(3)]), "changed", "edited");
  assert.equal(cachedDiff([row(1), row(2, { revision: "2" })], [row(1), row(2, { revision: "3" })]), "changed", "edited again");
  assert.equal(cachedDiff(page(1, 2, 3), [row(1), row(2, { deletedAt: "2026-12-04T09:00:00.000Z" }), row(3)]), "changed", "retracted");
  assert.equal(cachedDiff(page(1, 2, 3), page(1, 3)), "changed", "a row in the covered range is gone (hidden, removed)");
  assert.equal(cachedDiff(page(1, 3), page(1, 2, 3)), "changed", "a row new in the middle");
  assert.equal(cachedDiff(page(1, 2, 3), page(2, 3)), "changed", "an old row gone with nothing appended");
  assert.equal(cachedDiff([row(1), { ...row(2), seq: 5 }], [row(1), { ...row(2), seq: 6 }]), "changed", "a seq that moved");
  // An edit together with an append is still changed.
  assert.equal(cachedDiff(page(1, 2), [row(1, { revision: "2" }), row(2), row(3)]), "changed");
});

test("rowShapeOf compares bodyRevision, else editedAt; never the content or time formats", () => {
  const base = { id: "m1", seq: 1, content: "hello", createdAt: "2026-12-04T09:00:00.000Z" };
  assert.deepEqual(rowShapeOf(base), { id: "m1", seq: 1, revision: null, deletedAt: null });
  assert.deepEqual(rowShapeOf({ ...base, bodyRevision: 3, editedAt: "x" }), { id: "m1", seq: 1, revision: "3", deletedAt: null });
  assert.deepEqual(rowShapeOf({ ...base, editedAt: "2026-12-04T10:00:00.000Z" })?.revision, "2026-12-04T10:00:00.000Z");
  assert.equal(cachedDiff([rowShapeOf(base)!], [rowShapeOf({ ...base, content: "hello (rendered differently)" })!]), "same");
  assert.equal(rowShapeOf({ id: "pending", content: "x" }), null, "an optimistic row without a seq is never cached");
});

test("segments map from the page's window as the engine's fromMessageWindow does", () => {
  // A full latest page: [low, high], not reaching the oldest.
  assert.deepEqual(segmentFromMessageWindow(latestPageWindow([11, 12, 60], true, false), 5), { lowSeq: 11, highSeq: 60, reachesOldest: false, headAtVerify: true, verifiedAtMs: 5, source: "latest" });
  // Not full: it reaches the oldest...
  assert.deepEqual(segmentFromMessageWindow(latestPageWindow([3, 4], false, false), 5), { lowSeq: 1, highSeq: 4, reachesOldest: true, headAtVerify: true, verifiedAtMs: 5, source: "latest" });
  // ...unless the plan cut the history.
  assert.equal(segmentFromMessageWindow(latestPageWindow([3, 4], false, true), 5)?.reachesOldest, false);
  // An empty channel is the [0, 0] baseline.
  assert.deepEqual(segmentFromMessageWindow(latestPageWindow([], false, false), 5), { lowSeq: 0, highSeq: 0, reachesOldest: true, headAtVerify: true, verifiedAtMs: 5, source: "latest" });
  assert.equal(segmentFromMessageWindow(latestPageWindow([], false, true), 5), null, "empty behind a history limit covers nothing");
});

test("a row keeps its display fields only: attachments without URLs, unknown and per-viewer fields dropped", () => {
  const kept = displayRowOf({
    id: "m1",
    seq: 1,
    content: "hi",
    senderId: "u1",
    resolvedQuotes: { a: 1 },
    conversationContext: { x: 1 },
    randomId: "r",
    someFutureField: "secret",
    attachments: [{ id: "a1", filename: "f.png", mimeType: "image/png", sizeBytes: 3, thumbnailUrl: "https://x/sig=abc", rasterPreviewUrl: "https://y" }],
  });
  assert.deepEqual(kept, { id: "m1", seq: 1, content: "hi", senderId: "u1", attachments: [{ id: "a1", filename: "f.png", mimeType: "image/png", sizeBytes: 3 }] });
});

test("age buckets", () => {
  assert.equal(cachedAgeBucket(59 * 60_000), "<1h");
  assert.equal(cachedAgeBucket(23 * 3_600_000), "<1d");
  assert.equal(cachedAgeBucket(6 * 86_400_000), "<7d");
  assert.equal(cachedAgeBucket(8 * 86_400_000), ">=7d");
});
