import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { MAX_INLINE_QUOTES_PER_MESSAGE } from "@botiverse/raft-shared";
import {
  buildOptimisticResolvedQuotesFromBlocks,
  collapseEmptyExplicitGap,
  countComposerQuotes,
  createTextOnlyBlocks,
  hasComposerReplyText,
  insertQuoteAtCursor,
  insertTextGapAfterQuote,
  insertTextGapBeforeIndex,
  normalizeComposerBlocks,
  parseDraftToComposerBlocks,
  removeEmptyTextBlock,
  removeQuoteBlock,
  serializeComposerBlocks,
  updateTextBlock,
} from "../composerQuoteModel";
import type { ComposerBlock, ComposerQuoteBlock, ComposerTextBlock } from "../composerQuoteModel";
import type { PendingComposerQuote } from "../composerQuoteStore";

function makeQuote(idx: number, overrides?: Partial<PendingComposerQuote>): PendingComposerQuote {
  const shortHex = idx.toString(16).padStart(8, "0");
  return {
    messageId: `${shortHex}-1111-4222-8333-1234567890ab`,
    authorName: `Author${idx}`,
    authorType: idx % 2 === 0 ? "user" : "agent",
    createdAt: "2026-11-21T10:00:00.000Z",
    excerpt: `Quoted excerpt number ${idx}`,
    isPartial: idx % 2 === 1,
    ...overrides,
  };
}

describe("composerQuoteBlocks", () => {
  test("default quote-first insertion places quote above empty trailing text block and stacks consecutive quotes", () => {
    const q1 = makeQuote(1);
    const q2 = makeQuote(2);

    const r1 = insertQuoteAtCursor(createTextOnlyBlocks(""), q1, { offset: 0 });
    assert.equal(r1.status, "inserted");
    assert.equal(r1.blocks.length, 2);
    assert.equal(r1.blocks[0]?.kind, "quote");
    assert.equal(r1.blocks[1]?.kind, "text");
    assert.equal(r1.focusBlockId, r1.blocks[1]?.id);
    assert.equal(r1.focusOffset, 0);

    const r2 = insertQuoteAtCursor(r1.blocks, q2, { blockId: r1.focusBlockId, offset: 0 });
    assert.equal(r2.status, "inserted");
    assert.deepEqual(
      r2.blocks.map((b) => b.kind),
      ["quote", "quote", "text"],
    );
    assert.equal(countComposerQuotes(r2.blocks), 2);
    assert.equal(hasComposerReplyText(r2.blocks), false);
  });

  test("cursor split inserts quote in the middle of existing text and focuses the text block directly below", () => {
    const start = createTextOnlyBlocks("Intro line\nAfter line");
    const q1 = makeQuote(1);
    const res = insertQuoteAtCursor(start, q1, { blockId: start[0]!.id, offset: "Intro line".length });
    assert.equal(res.status, "inserted");
    assert.deepEqual(
      res.blocks.map((b) => (b.kind === "text" ? `text:${b.text}` : `quote:${b.quote.excerpt}`)),
      ["text:Intro line", "quote:Quoted excerpt number 1", "text:After line"],
    );
    assert.equal(res.focusBlockId, res.blocks[2]!.id);
    assert.equal(res.focusOffset, 0);
  });

  test("allows multiple different excerpts from the same messageId but rejects exact (messageId, normalizedExcerpt) duplicates", () => {
    const sharedId = "54a733de-1111-4222-8333-1234567890ab";
    const first = makeQuote(1, { messageId: sharedId, excerpt: "First point here" });
    const secondDifferent = makeQuote(2, { messageId: sharedId, excerpt: "Second point here" });
    const exactDup = makeQuote(3, { messageId: sharedId, excerpt: "  first   point HERE  " });

    const r1 = insertQuoteAtCursor(createTextOnlyBlocks(""), first, { offset: 0 });
    assert.equal(r1.status, "inserted");

    const r2 = insertQuoteAtCursor(r1.blocks, secondDifferent, { blockId: r1.focusBlockId, offset: 0 });
    assert.equal(r2.status, "inserted");
    assert.equal(countComposerQuotes(r2.blocks), 2);

    const r3 = insertQuoteAtCursor(r2.blocks, exactDup, { blockId: r2.focusBlockId, offset: 0 });
    assert.equal(r3.status, "duplicate");
    assert.equal(r3.duplicateBlockId, (r1.blocks[0] as ComposerQuoteBlock).id);
  });

  test("enforces MAX_INLINE_QUOTES_PER_MESSAGE (10) limit", () => {
    let blocks: ComposerBlock[] = createTextOnlyBlocks("");
    let focusId = blocks[0]!.id;
    for (let i = 1; i <= MAX_INLINE_QUOTES_PER_MESSAGE; i += 1) {
      const r = insertQuoteAtCursor(blocks, makeQuote(i), { blockId: focusId, offset: 0 });
      assert.equal(r.status, "inserted");
      blocks = r.blocks;
      focusId = r.focusBlockId;
    }
    assert.equal(countComposerQuotes(blocks), 10);

    const eleventh = insertQuoteAtCursor(blocks, makeQuote(11), { blockId: focusId, offset: 0 });
    assert.equal(eleventh.status, "limit");
    assert.equal(countComposerQuotes(eleventh.blocks), 10);
  });

  test("interleaving gap insertion above 1st quote and between stacked quotes collapses if left empty on blur", () => {
    const r1 = insertQuoteAtCursor(createTextOnlyBlocks(""), makeQuote(1), { offset: 0 });
    assert.equal(r1.status, "inserted");
    const r2 = insertQuoteAtCursor(r1.blocks, makeQuote(2), { blockId: r1.focusBlockId, offset: 0 });
    assert.equal(r2.status, "inserted");

    // Insert gap above quote 0
    const topGap = insertTextGapBeforeIndex(r2.blocks, 0);
    assert.deepEqual(topGap.blocks.map((b) => b.kind), ["text", "quote", "quote", "text"]);
    // Blur without typing collapses it cleanly
    const collapsedTop = collapseEmptyExplicitGap(topGap.blocks, topGap.focusBlockId);
    assert.deepEqual(collapsedTop.map((b) => b.kind), ["quote", "quote", "text"]);

    // Insert gap between quote 0 and quote 1, type reply, keep it
    const midGap = insertTextGapBeforeIndex(collapsedTop, 1);
    assert.deepEqual(midGap.blocks.map((b) => b.kind), ["quote", "text", "quote", "text"]);
    const typed = updateTextBlock(midGap.blocks, midGap.focusBlockId, "Reply to Q1");
    const afterBlur = collapseEmptyExplicitGap(typed, midGap.focusBlockId);
    assert.deepEqual(
      afterBlur.map((b) => (b.kind === "text" ? b.text : "Q")),
      ["Q", "Reply to Q1", "Q", ""],
    );

    // Emptying a non-trailing gap and blurring collapses it back
    const emptied = updateTextBlock(afterBlur, midGap.focusBlockId, "");
    const collapsedEmptied = collapseEmptyExplicitGap(emptied, midGap.focusBlockId);
    assert.deepEqual(collapsedEmptied.map((b) => b.kind), ["quote", "quote", "text"]);
  });

  test("deleting a quote card losslessly merges surrounding text and places caret at the merge seam", () => {
    const start = createTextOnlyBlocks("Hello");
    const r1 = insertQuoteAtCursor(start, makeQuote(1), { blockId: start[0]!.id, offset: 5 });
    assert.equal(r1.status, "inserted");
    const withAfter = updateTextBlock(r1.blocks, r1.focusBlockId, "World");
    const quoteId = (withAfter[1] as ComposerQuoteBlock).id;

    const removed = removeQuoteBlock(withAfter, quoteId);
    assert.equal(countComposerQuotes(removed.blocks), 0);
    assert.equal(removed.blocks.length, 1);
    assert.equal((removed.blocks[0] as ComposerTextBlock).text, "Hello\nWorld");
    assert.equal(removed.focusBlockId, removed.blocks[0]!.id);
    assert.equal(removed.focusOffset, "Hello".length);
  });

  test("insertTextGapAfterQuote and removeEmptyTextBlock manage interleaved gaps without deleting adjacent quotes", () => {
    const r1 = insertQuoteAtCursor(createTextOnlyBlocks(""), makeQuote(1), { offset: 0 });
    assert.equal(r1.status, "inserted");
    const r2 = insertQuoteAtCursor(r1.blocks, makeQuote(2), { blockId: r1.focusBlockId, offset: 0 });
    assert.equal(r2.status, "inserted");

    const q1 = r2.blocks[0] as ComposerQuoteBlock;
    const afterQ1 = insertTextGapAfterQuote(r2.blocks, q1.id);
    assert.deepEqual(afterQ1.blocks.map((b) => b.kind), ["quote", "text", "quote", "text"]);
    assert.equal(afterQ1.focusBlockId, afterQ1.blocks[1]!.id);

    // Clicking insert-below again when text already follows reuses the existing text block
    const reused = insertTextGapAfterQuote(afterQ1.blocks, q1.id);
    assert.equal(reused.blocks.length, afterQ1.blocks.length);
    assert.equal(reused.focusBlockId, afterQ1.focusBlockId);

    // Removing the empty interleaved gap removes ONLY the empty row — both quotes remain intact
    const removedGap = removeEmptyTextBlock(afterQ1.blocks, afterQ1.focusBlockId);
    assert.deepEqual(removedGap.blocks.map((b) => b.kind), ["quote", "quote", "text"]);
    assert.equal(countComposerQuotes(removedGap.blocks), 2);
    assert.equal(removedGap.focusBlockId, removedGap.blocks[2]!.id);

    // Removing an empty intro gap above quote 0 also keeps both quotes intact
    const introGap = insertTextGapBeforeIndex(removedGap.blocks, 0);
    assert.deepEqual(introGap.blocks.map((b) => b.kind), ["text", "quote", "quote", "text"]);
    const removedIntro = removeEmptyTextBlock(introGap.blocks, introGap.focusBlockId);
    assert.deepEqual(removedIntro.blocks.map((b) => b.kind), ["quote", "quote", "text"]);
    assert.equal(countComposerQuotes(removedIntro.blocks), 2);
  });

  test("serialize -> parseDraftToComposerBlocks round-trips intro + interleaved quotes + trailing reply and builds optimistic resolvedQuotes", () => {
    const q1 = makeQuote(1);
    const q2 = makeQuote(2);
    const blocks: ComposerBlock[] = normalizeComposerBlocks([
      { id: "t1", kind: "text", text: "Quick intro:" },
      { id: "q1", kind: "quote", quote: q1 },
      { id: "t2", kind: "text", text: "Reply to first" },
      { id: "q2", kind: "quote", quote: q2 },
      { id: "t3", kind: "text", text: "Closing note" },
    ]);

    const wire = serializeComposerBlocks(blocks);
    assert.equal(
      wire,
      [
        "Quick intro:",
        "",
        "> Quoted excerpt number 1",
        `> msg=${q1.messageId.slice(0, 8)}`,
        "",
        "Reply to first",
        "",
        "> Quoted excerpt number 2",
        `> msg=${q2.messageId.slice(0, 8)}`,
        "",
        "Closing note",
      ].join("\n"),
    );

    const parsed = parseDraftToComposerBlocks(wire, (refId, excerpt) => {
      const match = [q1, q2].find((q) => q.messageId.startsWith(refId));
      return {
        messageId: match?.messageId ?? refId,
        authorName: match?.authorName ?? "User",
        authorType: match?.authorType ?? "user",
        createdAt: match?.createdAt ?? "",
        excerpt,
        isPartial: match?.isPartial ?? false,
      };
    });

    assert.equal(countComposerQuotes(parsed), 2);
    assert.equal(serializeComposerBlocks(parsed), wire);

    const optimistic = buildOptimisticResolvedQuotesFromBlocks(parsed);
    assert.ok(optimistic);
    assert.equal(optimistic["0"]?.messageId, q1.messageId);
    assert.equal(optimistic["0"]?.author.name, q1.authorName);
    assert.equal(optimistic["1"]?.messageId, q2.messageId);
    assert.equal(optimistic["1"]?.isPartial, q2.isPartial);
  });
});
