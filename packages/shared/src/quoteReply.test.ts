import assert from "node:assert/strict";
import { test } from "vitest";
import {
  buildWholeMessageQuoteExcerpt,
  extractQuoteReplyPreviewText,
  extractSameConversationQuoteBlocks,
  formatPlainBlockquote,
  hasSameConversationQuoteRef,
  MAX_INLINE_QUOTES_PER_MESSAGE,
  parseMessageQuoteSegments,
  projectInlineQuoteContent,
  serializeInlineQuoteBlocks,
  serializeInlineQuoteReply,
  stripLeadingQuoteReplyBlocks,
  stripQuoteReplyRefsForPreview,
  verifyQuoteExcerptInContent,
} from "./quoteReply";

test("parseMessageQuoteSegments parses single top quote and multi-point interleaved quotes", () => {
  const content = [
    "> first quoted sentence",
    "> msg=54a733de",
    "",
    "Reply to point 1.",
    "",
    "> second quoted sentence",
    "> second line of quote",
    "> msg=91C2B8AA",
    "",
    "Reply to point 2.",
  ].join("\n");

  assert.equal(hasSameConversationQuoteRef(content), true);
  const segments = parseMessageQuoteSegments(content);
  assert.deepEqual(segments, [
    {
      kind: "quote_block",
      blockIndex: 0,
      excerpt: "first quoted sentence",
      refId: "54a733de",
      rawMarkdown: "> first quoted sentence\n> msg=54a733de",
    },
    { kind: "text", text: "Reply to point 1." },
    {
      kind: "quote_block",
      blockIndex: 1,
      excerpt: "second quoted sentence\nsecond line of quote",
      refId: "91c2b8aa",
      rawMarkdown: "> second quoted sentence\n> second line of quote\n> msg=91C2B8AA",
    },
    { kind: "text", text: "Reply to point 2." },
  ]);
});

test("parseMessageQuoteSegments ignores plain blockquotes, cross-channel refs, bare msg=, and fenced code blocks", () => {
  const content = [
    "> legacy plain quote",
    "",
    "> #proj-frontend msg=f901c2d3",
    "",
    "> msg=54a733de",
    "",
    "```markdown",
    "> code example quote",
    "> msg=54a733de",
    "```",
    "",
    "~~~txt",
    "> tilde fence quote",
    "> msg=deadbeef",
    "~~~",
  ].join("\n");

  const blocks = extractSameConversationQuoteBlocks(content);
  assert.deepEqual(blocks, []);
});

test("serializeInlineQuoteReply produces canonical 8-char shortId unified format", () => {
  const serialized = serializeInlineQuoteReply(
    "Line one\nLine two",
    "54a733de-0001-4000-8000-000000000001",
    "Sounds good.",
  );
  assert.equal(serialized, "> Line one\n> Line two\n> msg=54a733de\n\nSounds good.");
  const blocks = extractSameConversationQuoteBlocks(serialized);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.excerpt, "Line one\nLine two");
  assert.equal(blocks[0]?.refId, "54a733de");
});

test("selected excerpts keep authored whitespace through serialization and parsing", () => {
  const excerpt = "  task #41  \n\n  read the **plan** ";
  const wire = serializeInlineQuoteReply(excerpt, "54a733de", "");
  assert.equal(extractSameConversationQuoteBlocks(wire)[0]?.excerpt, excerpt);
});

test("formatPlainBlockquote strips nothing from excerpt and adds > markers", () => {
  assert.equal(formatPlainBlockquote("hello\nworld"), "> hello\n> world");
  assert.equal(formatPlainBlockquote("hello\n\nworld"), "> hello\n>\n> world");
});

test("buildWholeMessageQuoteExcerpt uses 120-char first-line truncation and strips leading quote blocks", () => {
  const longFirstLine = "a".repeat(140) + "\nsecond line";
  const res = buildWholeMessageQuoteExcerpt(longFirstLine);
  assert.equal(res.truncated, true);
  assert.equal(res.excerpt, `${"a".repeat(120)}…`);

  const replyWithQuote = "> ancestor quote\n> msg=11111111\n\nMy own answer here.";
  assert.equal(stripLeadingQuoteReplyBlocks(replyWithQuote), "My own answer here.");
  assert.deepEqual(buildWholeMessageQuoteExcerpt(replyWithQuote), {
    excerpt: "My own answer here.",
    truncated: false,
  });
});

test("verifyQuoteExcerptInContent verifies verbatim, stripped Markdown, whole truncated opening, and rejects spoofing", () => {
  const target = "First line with **bold** and `code` and [a link](https://example.com).\n\nSecond paragraph has key detail.";

  assert.deepEqual(verifyQuoteExcerptInContent("key detail", target), {
    verified: true,
    isPartial: true,
  });

  // Rendered HTML text selection strips markdown syntax
  assert.deepEqual(verifyQuoteExcerptInContent("with bold and code and a link", target), {
    verified: true,
    isPartial: true,
  });

  // Whole-message 120-char truncated opening
  const whole = buildWholeMessageQuoteExcerpt(target).excerpt;
  assert.deepEqual(verifyQuoteExcerptInContent(whole, target), {
    verified: true,
    isPartial: false,
  });

  // Spoofed/paraphrased quote MUST fail verification
  assert.deepEqual(verifyQuoteExcerptInContent("words never written here", target), {
    verified: false,
    isPartial: false,
  });
});

test("serializeInlineQuoteBlocks and stripQuoteReplyRefsForPreview handle multi-quote interleaved layouts", () => {
  assert.equal(MAX_INLINE_QUOTES_PER_MESSAGE, 10);

  const serialized = serializeInlineQuoteBlocks([
    { kind: "text", text: "@Sage three quick answers:" },
    { kind: "quote", excerpt: "First question", targetMessageId: "54a733de-1111-4111-8111-111111111111" },
    { kind: "text", text: "Answer 1" },
    { kind: "quote", excerpt: "Second question\nsecond line", targetMessageId: "91c2b8aa-2222-4222-8222-222222222222" },
    { kind: "text", text: "   " },
    { kind: "quote", excerpt: "Third question", targetMessageId: "91c2b8aa-2222-4222-8222-222222222222" },
    { kind: "text", text: "Answer 2+3" },
  ]);

  assert.equal(
    serialized,
    [
      "@Sage three quick answers:",
      "",
      "> First question",
      "> msg=54a733de",
      "",
      "Answer 1",
      "",
      "> Second question",
      "> second line",
      "> msg=91c2b8aa",
      "",
      "> Third question",
      "> msg=91c2b8aa",
      "",
      "Answer 2+3",
    ].join("\n"),
  );

  // Round-trip via parseMessageQuoteSegments preserves exact order and count (including same message twice).
  const parsed = parseMessageQuoteSegments(serialized);
  assert.equal(parsed.filter((s) => s.kind === "quote_block").length, 3);
  assert.equal(parsed[0]?.kind, "text");
  assert.equal(parsed[1]?.kind, "quote_block");
  assert.equal(parsed[3]?.kind, "quote_block");
  assert.equal(parsed[4]?.kind, "quote_block");

  // Preview strips `> msg=<id>` lines while keeping readable blockquotes and replies.
  const preview = stripQuoteReplyRefsForPreview(serialized);
  assert.ok(!preview.includes("msg=54a733de"));
  assert.ok(!preview.includes("msg=91c2b8aa"));
  assert.ok(preview.includes("> First question"));
  assert.ok(preview.includes("Answer 2+3"));
});

test("extractQuoteReplyPreviewText leads with the reply text, falls back to clean excerpt, and handles collapsed/truncated refs", () => {
  // Single quote + reply (Oscar's InlineThreadReplies reproduction)
  const reply = serializeInlineQuoteReply(
    "Status page banner goes live at 9:00 PT",
    "c54e1234-1111-4111-8111-111111111111",
    "Can we move it to 8:30 so it's up before the flags flip?",
  );
  assert.equal(
    extractQuoteReplyPreviewText(reply),
    "Can we move it to 8:30 so it's up before the flags flip?",
  );

  // Multiple leading quotes + reply
  const multiLead = serializeInlineQuoteBlocks([
    { kind: "quote", excerpt: "Point A", targetMessageId: "11111111-1111-4111-8111-111111111111" },
    { kind: "quote", excerpt: "Point B", targetMessageId: "22222222-2222-4222-8222-222222222222" },
    { kind: "text", text: "Agree with both." },
  ]);
  assert.equal(extractQuoteReplyPreviewText(multiLead), "Agree with both.");

  // Interleaved intro + quotes + answers
  const interleaved = serializeInlineQuoteBlocks([
    { kind: "text", text: "@Sage three quick answers:" },
    { kind: "quote", excerpt: "First question", targetMessageId: "54a733de-1111-4111-8111-111111111111" },
    { kind: "text", text: "Answer 1" },
    { kind: "quote", excerpt: "Second question", targetMessageId: "91c2b8aa-2222-4222-8222-222222222222" },
    { kind: "text", text: "Answer 2" },
  ]);
  assert.equal(
    extractQuoteReplyPreviewText(interleaved),
    "@Sage three quick answers:\n\nAnswer 1\n\nAnswer 2",
  );

  // Quote-only message (no reply body): falls back to clean excerpt without `>` or `> msg=`
  const quoteOnly = serializeInlineQuoteReply("Status page banner goes live at 9:00 PT", "c54e1234", "");
  assert.equal(extractQuoteReplyPreviewText(quoteOnly), "Status page banner goes live at 9:00 PT");

  // Multi-line truncated right inside `> msg=c54e1…`
  assert.equal(
    extractQuoteReplyPreviewText("> Status page banner goes live at 9:00 PT\n> msg=c54e1…"),
    "Status page banner goes live at 9:00 PT…",
  );
  assert.equal(
    stripQuoteReplyRefsForPreview("> Status page banner goes live at 9:00 PT\n> msg=c54e1…"),
    "> Status page banner goes live at 9:00 PT…",
  );

  // Single-line whitespace-collapsed legacy/SQL/search previews (full and truncated mid-ref)
  assert.equal(
    extractQuoteReplyPreviewText("> Status page banner goes live at 9:00 PT > msg=c54e1234 Can we move it to 8:30?"),
    "Can we move it to 8:30?",
  );
  assert.equal(
    extractQuoteReplyPreviewText("> Status page banner goes live at 9:00 PT > msg=c54e1…"),
    "Status page banner goes live at 9:00 PT…",
  );
  assert.equal(
    stripQuoteReplyRefsForPreview("> Status page banner goes live at 9:00 PT > msg=c54e1234 Can we move it to 8:30?"),
    "> Status page banner goes live at 9:00 PT Can we move it to 8:30?",
  );
  assert.equal(
    stripQuoteReplyRefsForPreview("> Status page banner goes live at 9:00 PT > msg=c54e1…"),
    "> Status page banner goes live at 9:00 PT…",
  );

  // Plain blockquotes (without `> msg=<id>`), cross-channel refs, and code fences stay untouched
  const plainQuote = "> legacy plain quote\n\nMy reply";
  assert.equal(extractQuoteReplyPreviewText(plainQuote), plainQuote);
  const fenced = "```markdown\n> code quote\n> msg=54a733de\n```";
  assert.equal(extractQuoteReplyPreviewText(fenced), fenced);
  assert.equal(stripQuoteReplyRefsForPreview(fenced), fenced);
  const prose = "Check #general msg=54a733de when x > y";
  assert.equal(extractQuoteReplyPreviewText(prose), prose);
});

test("reader projection replaces just the referenced spans, including legacy UUIDs and the over-limit tail", () => {
  const ref = "12345678-9abc-4def-8123-456789abcdef";
  const sample = `> synthetic\n> msg=${ref}`;
  const example = `~~~\n${sample}\n~~~\n\n`;
  const reply = [example + sample, "Own reply", ...Array(11).fill(sample)].join("\n\n");
  const content = projectInlineQuoteContent(reply, new Map([[0, "(quoted message deleted)"]]));
  assert.ok(content.startsWith(example + `> (quoted message deleted)\n> msg=${ref}\n\nOwn reply`));
  assert.equal(content.match(/synthetic/g)?.length, 1);
  assert.equal(content.match(/quoted message unavailable/g)?.length, 11);
});
