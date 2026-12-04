import assert from "node:assert/strict";

import { heldReadAdvance } from "./heldContextShown";

const whole = (seq: number) => ({ seq, content: `short ${seq}` });
const cut = (seq: number) => ({ seq, content: "x".repeat(2_000) });

function advance(heldMessages: unknown[], opts: { counted?: number; seenExactSeqs?: number[]; flag?: boolean } = {}) {
  const result = heldReadAdvance({
    heldMessages,
    cutPreviewUnseen: opts.flag ?? true,
    countedRows: opts.counted ?? heldMessages.length,
    latestSeq: 20,
    seenExactSeqs: opts.seenExactSeqs,
    boundarySeq: 9,
  });
  // The two counters split the whole rows a full advance did not cover.
  if (result.kind !== "full") {
    const wholeCount = (opts.flag ?? true)
      ? heldMessages.filter((message) => !String((message as { content: string }).content).startsWith("xxx")).length
      : heldMessages.length;
    assert.equal(result.rowsAdvancedPartial + result.rowsWholeAfterFirstProblem, wholeCount);
  }
  return result;
}

test("every counted row whole: the position moves to the latest seq", () => {
  assert.deepEqual(advance([whole(10), whole(11), whole(12)]), {
    kind: "full", throughSeq: 20, rowsAdvancedPartial: 0, rowsWholeAfterFirstProblem: 0,
  });
});

test("a cut row in the middle: whole rows before it are read, it and the rest stay unread", () => {
  assert.deepEqual(advance([whole(10), whole(11), cut(12), whole(13)]), {
    kind: "partial", throughSeq: 11, rowsAdvancedPartial: 2, rowsWholeAfterFirstProblem: 1,
  });
});

test("an attested row in the middle stops the position before it", () => {
  // 12 was left out of the window because the agent attested it.
  assert.deepEqual(advance([whole(10), whole(11), whole(13), whole(14)], { seenExactSeqs: [12] }), {
    kind: "partial", throughSeq: 11, rowsAdvancedPartial: 2, rowsWholeAfterFirstProblem: 2,
  });
  // Attested seqs outside (boundary, latest] do not count.
  assert.equal(advance([whole(10), whole(11)], { seenExactSeqs: [5, 25] }).kind, "full");
});

test("rows the context cap left out are the oldest, so nothing moves", () => {
  // Five counted, the window kept the newest three.
  assert.deepEqual(advance([whole(13), whole(14), whole(15)], { counted: 5 }), {
    kind: "none", throughSeq: null, rowsAdvancedPartial: 0, rowsWholeAfterFirstProblem: 3,
  });
});

test("the first problem row comes first: nothing moves", () => {
  assert.deepEqual(advance([cut(10), whole(11), whole(12)]), {
    kind: "none", throughSeq: null, rowsAdvancedPartial: 0, rowsWholeAfterFirstProblem: 2,
  });
  assert.deepEqual(advance([whole(11), whole(12)], { seenExactSeqs: [10] }), {
    kind: "none", throughSeq: null, rowsAdvancedPartial: 0, rowsWholeAfterFirstProblem: 2,
  });
});

test("the earliest of several problems decides", () => {
  assert.deepEqual(advance([whole(10), whole(12), cut(13), whole(14)], { seenExactSeqs: [11] }), {
    kind: "partial", throughSeq: 10, rowsAdvancedPartial: 1, rowsWholeAfterFirstProblem: 2,
  });
});

test("with the flag off nothing changes: cut and attested rows do not hold the position, omitted rows still do", () => {
  assert.equal(advance([whole(10), cut(11)], { flag: false }).kind, "full");
  assert.equal(advance([whole(10), whole(12)], { flag: false, seenExactSeqs: [11] }).kind, "full");
  assert.deepEqual(advance([whole(13), cut(14)], { flag: false, counted: 4 }), {
    kind: "none", throughSeq: null, rowsAdvancedPartial: 0, rowsWholeAfterFirstProblem: 2,
  });
});
