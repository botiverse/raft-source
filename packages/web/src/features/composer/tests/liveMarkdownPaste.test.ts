import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { pastedMarkdown } from "../liveMarkdownPaste";
import { GOOGLE_DOCS_HTML, GOOGLE_DOCS_MARKDOWN, GOOGLE_DOCS_PLAIN_LINE_HTML, NOTION_HTML, NOTION_MARKDOWN } from "./fixtures/pastedClipboardHtml";

// #triage:#673: pasted rich text from the editors people copy from most
// becomes the Markdown the format tools would have written.

test("Google Docs: span-styled bold, italic and strikethrough keep their marks; lists are one line per item", () => {
  assert.equal(pastedMarkdown(GOOGLE_DOCS_HTML), GOOGLE_DOCS_MARKDOWN);
});

test("Google Docs: the font-weight:normal wrapper around the whole paste does not make it bold", () => {
  assert.equal(pastedMarkdown(GOOGLE_DOCS_PLAIN_LINE_HTML), "Just a plain line");
});

test("Notion: semantic tags, a nested list and a numbered list that starts at 3", () => {
  assert.equal(pastedMarkdown(NOTION_HTML), NOTION_MARKDOWN);
});

test("styled emphasis inside what is already bold or italic adds no second mark; spaces stay outside the marks", () => {
  assert.equal(pastedMarkdown('<p><strong>all <span style="font-weight:700">bold</span></strong></p>'), "**all bold**");
  assert.equal(pastedMarkdown('<p><em>all <span style="font-style:italic">italic</span></em></p>'), "_all italic_");
  assert.equal(pastedMarkdown('<p>a<span style="font-weight:bold"> spaced </span>b</p>'), "a **spaced** b");
  assert.equal(pastedMarkdown('<p><span style="font-weight:700"> </span>x</p>'), "x");
});

test("a list item's own paragraphs: a blank line between them, continuation indented to the marker", () => {
  assert.equal(pastedMarkdown("<ol><li><p>one</p><p>more</p></li><li>two</li></ol>"), "1. one\n\n   more\n2. two");
});

test("Google Docs' run of spans with the same emphasis (split by a colour or a link) is one marked run", () => {
  assert.equal(pastedMarkdown('<p><span style="font-weight:700">Bold </span><span style="font-weight:700;color:red">text</span> after</p>'), "**Bold text** after");
  assert.equal(pastedMarkdown('<p><span style="font-weight:700">Bold </span><span style="font-weight:700;font-style:italic">both</span></p>'), "**Bold _both_**");
  // Bold and italic, then italic only: the bold closes inside the italic it opened in.
  assert.equal(pastedMarkdown('<p><span style="font-weight:700;font-style:italic">Word</span><span style="font-style:italic"> rest</span></p>'), "**_Word_** _rest_");
});

test("strikethrough is the format bar's ~~, from a tag or a style", () => {
  assert.equal(pastedMarkdown("<p><del>gone</del> and <s>this</s></p>"), "~~gone~~ and ~~this~~");
  assert.equal(pastedMarkdown('<p><del>a <span style="text-decoration:line-through">b</span></del></p>'), "~~a b~~");
});
