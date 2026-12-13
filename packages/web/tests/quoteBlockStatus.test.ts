import assert from "node:assert/strict";
import { parseMessageQuoteSegments, projectInlineQuoteContent } from "@botiverse/raft-shared";
import {
  parseQuoteStatuses,
  quoteBlockStatusFor,
  quotePlaceholderStatus,
  splitBareQuoteRefs,
} from "../src/components/message/quoteBlockStatus";

// What a reply shows for each message it quotes (slock#18101): the server's
// `quoteStatuses` and the placeholder words it writes in a quote's place.

const DELETED = "5a1e0c3d-7b2f-4e8a-9c41-0d2b6f3e8a01";

test("quoteStatuses: read as the server keys them, `hidden` looks deleted, anything else is dropped", () => {
  const parsed = parseQuoteStatuses({
    "0": { index: 0, msgId: "5a1e0c3d", status: "deleted" },
    "1": { index: 1, msgId: "6b2f1d4e", status: "edited" },
    "2": { index: 2, msgId: "7c3a2e5f", status: "unavailable" },
    "3": { index: 3, msgId: "8d4b3f6a", status: "hidden" },
    "4": { index: 5, msgId: "9e5c4a7b", status: "deleted" }, // key and index disagree
    "6": { index: 6, msgId: "", status: "deleted" },
    "7": { index: 7, msgId: "0f6d5b8c", status: "gone" },
  });
  assert.deepEqual([...(parsed ?? new Map()).entries()].map(([index, entry]) => [index, entry.status]), [
    [0, "deleted"],
    [1, "edited"],
    [2, "unavailable"],
    [3, "deleted"],
  ]);
  assert.equal(parseQuoteStatuses({}), null);
  assert.equal(parseQuoteStatuses([{ index: 0, msgId: "5a1e0c3d", status: "deleted" }]), null);
  assert.equal(parseQuoteStatuses(undefined), null);
});

test("a status names its block's message by short id or UUID, else the block reads unavailable", () => {
  const statuses = parseQuoteStatuses({ "0": { index: 0, msgId: "5a1e0c3d", status: "deleted" } });
  assert.equal(quoteBlockStatusFor(statuses, { blockIndex: 0, refId: DELETED }), "deleted");
  assert.equal(quoteBlockStatusFor(statuses, { blockIndex: 0, refId: "5a1e0c3d" }), "deleted");
  assert.equal(quoteBlockStatusFor(statuses, { blockIndex: 0, refId: "6b2f1d4e" }), "unavailable");
  assert.equal(quoteBlockStatusFor(statuses, { blockIndex: 1, refId: "6b2f1d4e" }), null);
  assert.equal(quoteBlockStatusFor(null, { blockIndex: 0, refId: "5a1e0c3d", excerpt: "real words" }), null);
});

test("the server's placeholder words name their status when no status came (a room broadcast's copy)", () => {
  // What the server sends: a room broadcast projects every quote with no excerpts.
  const broadcast = projectInlineQuoteContent(`> the words\n> msg=5a1e0c3d\n\nreply`);
  const [block] = parseMessageQuoteSegments(broadcast);
  assert.equal(block?.kind, "quote_block");
  if (block?.kind !== "quote_block") return;
  assert.equal(quoteBlockStatusFor(null, block), "unavailable");
  // And each placeholder a reader's own copy may carry.
  assert.equal(quotePlaceholderStatus("(quoted message deleted)"), "deleted");
  assert.equal(quotePlaceholderStatus("(quoted text was edited)"), "edited");
  assert.equal(quotePlaceholderStatus("(quoted message unavailable)"), "unavailable");
  assert.equal(quotePlaceholderStatus("(quoted message deleted) and more"), null);
  // A status that came wins over the words.
  const statuses = parseQuoteStatuses({ "0": { index: 0, msgId: "5a1e0c3d", status: "deleted" } });
  assert.equal(quoteBlockStatusFor(statuses, block), "deleted");
});

test("a blockquote holding only `msg=<id>` is split out of the text; fenced code and other quotes stay text", () => {
  assert.deepEqual(splitBareQuoteRefs("> msg=5a1e0c3d\n\nreply"), [
    { kind: "bare_ref", refId: "5a1e0c3d" },
    { kind: "text", text: "reply" },
  ]);
  assert.deepEqual(splitBareQuoteRefs(`before\n\n>\n> msg=${DELETED.toUpperCase()}\n>\nafter`), [
    { kind: "text", text: "before" },
    { kind: "bare_ref", refId: DELETED },
    { kind: "text", text: "after" },
  ]);
  const fenced = "```\n> msg=5a1e0c3d\n```";
  assert.deepEqual(splitBareQuoteRefs(fenced), [{ kind: "text", text: fenced }]);
  const plainQuote = "> msg=5a1e0c3d is how a quote ends";
  assert.deepEqual(splitBareQuoteRefs(plainQuote), [{ kind: "text", text: plainQuote }]);
  const twoLines = "> msg=5a1e0c3d\n> msg=6b2f1d4e";
  assert.deepEqual(splitBareQuoteRefs(twoLines), [{ kind: "text", text: twoLines }]);
  // The shared parser leaves such a block in the text, and doesn't count it.
  const segments = parseMessageQuoteSegments("> msg=5a1e0c3d\n\n> words\n> msg=6b2f1d4e\n\nreply");
  assert.deepEqual(segments.map((segment) => (segment.kind === "quote_block" ? segment.blockIndex : segment.kind)), ["text", 0, "text"]);
});
