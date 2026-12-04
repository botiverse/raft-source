// A Slack member picked in Slack, in a Slack-bridged message: the body holds
// the label the bridge wrote (`+slack:tygg`, `+slack:"Bob Smith"`), and the
// message row says where (`externalMentionSpans`). The chip is drawn at that
// place only, by position, never by the text: the same text typed by hand, or
// a second member with the same name, is not that member. Drawn through the
// real message plugin chain; clicks are in externalMentionSpans.behavior.test.tsx.
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import {
  MESSAGE_MARKDOWN_REHYPE_PLUGINS,
  messageMarkdownRemarkPlugins,
} from "../src/components/message/messageMarkdownSecurity";
import { createMessageRefsPlugin } from "../src/components/message/messageMarkdownRefs";
import type { MentionEntry } from "../src/components/message/messageMarkdownRefs";
import { externalMentionSpansOf } from "../src/components/message/externalMentionSpans";
import type { ExternalMentionSpan } from "../src/components/message/externalMentionSpans";

/** The span of the `nth` (0-based) occurrence of `label` in `content`. */
function spanOf(content: string, label: string, id: string, nth = 0): ExternalMentionSpan {
  let start = -1;
  for (let seen = 0; seen <= nth; seen += 1) start = content.indexOf(label, start + 1);
  assert.ok(start >= 0, `${label} #${nth} is in the body`);
  return { id, label, start, end: start + label.length };
}

function draw(content: string, spans: readonly ExternalMentionSpan[], structured = new Map<string, MentionEntry>()): string {
  const refs = createMessageRefsPlugin({
    channels: [],
    mentionMap: new Map(),
    structuredMentionMap: structured,
    resolveTaskRefChannelId: () => null,
    localTaskRefLabel: (target) => `#${target.taskNumber}`,
    threadRefAuthorityUnavailable: false,
    externalMentionSpans: spans,
  });
  return renderToStaticMarkup(createElement(ReactMarkdown, {
    children: content,
    remarkPlugins: messageMarkdownRemarkPlugins(refs),
    rehypePlugins: MESSAGE_MARKDOWN_REHYPE_PLUGINS,
  }));
}

function decodeHtmlText(text: string): string {
  return text.replace(/&quot;/gu, "\"").replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&#x27;/gu, "'").replace(/&amp;/gu, "&");
}

/** Each chip drawn: [its text, its mention type, its id]. */
function chips(html: string): string[][] {
  return [...html.matchAll(/<a data-mention="[^"]*" data-mention-type="([^"]*)" data-mention-id="([^"]*)">([^<]*)<\/a>/gu)]
    .map(([, type, id, text]) => [decodeHtmlText(text!), type!, id!]);
}

test("a typed @tygg stays text; only the picked +slack:tygg span is a chip, the Slack member's", () => {
  const content = "@tygg said hi to +slack:tygg";
  const html = draw(content, [spanOf(content, "+slack:tygg", "proj-tygg")]);
  assert.deepEqual(chips(html), [["+slack:tygg", "external", "proj-tygg"]]);
  assert.match(html, /^<p>@tygg said hi to <a /u);
});

test("a display-name label chips its whole quoted span", () => {
  const content = "ask +slack:\"Bob Smith\" now";
  assert.deepEqual(chips(draw(content, [spanOf(content, "+slack:\"Bob Smith\"", "proj-bob")])), [
    ["+slack:\"Bob Smith\"", "external", "proj-bob"],
  ]);
});

test("+slack:tygg typed by hand is text, next to the picked one and on its own", () => {
  const content = "+slack:tygg typed, +slack:tygg picked";
  const html = draw(content, [spanOf(content, "+slack:tygg", "proj-tygg", 1)]);
  assert.deepEqual(chips(html), [["+slack:tygg", "external", "proj-tygg"]]);
  assert.match(html, /^<p>\+slack:tygg typed, <a /u, "the typed one, first, is text");
  assert.deepEqual(chips(draw("hello +slack:tygg and +slack:\"Bob Smith\"", [])), []);
});

test("two members with the same display name each chip at their own place", () => {
  const content = "+slack:\"Sam Lee\" and +slack:\"Sam Lee\"";
  assert.deepEqual(chips(draw(content, [
    spanOf(content, "+slack:\"Sam Lee\"", "proj-sam-1", 0),
    spanOf(content, "+slack:\"Sam Lee\"", "proj-sam-2", 1),
  ])), [
    ["+slack:\"Sam Lee\"", "external", "proj-sam-1"],
    ["+slack:\"Sam Lee\"", "external", "proj-sam-2"],
  ]);
});

test("offsets are JS string indices: an emoji and a CJK character before the label", () => {
  const content = "😀中 +slack:tygg";
  const span = spanOf(content, "+slack:tygg", "proj-tygg");
  assert.equal(span.start, 4);
  assert.deepEqual(chips(draw(content, [span])), [["+slack:tygg", "external", "proj-tygg"]]);
});

test("escaped and code-span labels chip as the characters shown, never as a link or a line break", () => {
  const escaped = "+slack:\"Ann \\*bold\\* \\& \\$x\\$\"";
  const underscore = "+slack:john\\_doe";
  const www = "`+slack:www.example.com`";
  const lineBreak = "`+slack:\"line\\\\nbreak\"`";
  const content = `${escaped} ${underscore} ${www} ${lineBreak} end`;
  const html = draw(content, [
    spanOf(content, escaped, "proj-a"),
    spanOf(content, underscore, "proj-b"),
    spanOf(content, www, "proj-c"),
    spanOf(content, lineBreak, "proj-d"),
  ]);
  assert.deepEqual(chips(html).map(([text]) => text), [
    "+slack:\"Ann *bold* & $x$\"",
    "+slack:john_doe",
    "+slack:www.example.com",
    "+slack:\"line\\\\nbreak\"",
  ]);
  assert.doesNotMatch(html, /href="[^"]*example\.com/u, "the name is not linked");
  assert.doesNotMatch(html, /<br|<em|<code|<span class="katex/u, "nothing in a name restyles it");
});

test("no chip where the body no longer holds the label, inside a quote, or across Markdown structure", () => {
  const content = "> quoted +slack:tygg\n\nstale +slack:tygg and *em* x";
  assert.deepEqual(chips(draw(content, [
    spanOf(content, "+slack:tygg", "proj-tygg", 0),
    { id: "proj-tygg", label: "+slack:tygg", start: 0, end: 11 },
    spanOf(content, "*em* x", "proj-bob"),
  ])), []);
});

test("a label inside emphasis or before a hard break still chips", () => {
  const content = "*see +slack:tygg* and +slack:ada  \nnext";
  assert.deepEqual(chips(draw(content, [
    spanOf(content, "+slack:tygg", "proj-tygg"),
    spanOf(content, "+slack:ada", "proj-ada"),
  ])), [["+slack:tygg", "external", "proj-tygg"], ["+slack:ada", "external", "proj-ada"]]);
});

test("a Raft-authored @handle mention of a Slack member chips as before", () => {
  const structured = new Map<string, MentionEntry>([["slackhandle", { displayName: "slackhandle", type: "external", id: "proj-raft" }]]);
  assert.deepEqual(chips(draw("hi @slackhandle", [], structured)), [["@slackhandle", "external", "proj-raft"]]);
});

test("only well-formed spans are read from a message row", () => {
  assert.deepEqual(externalMentionSpansOf({}), []);
  assert.deepEqual(externalMentionSpansOf({ externalMentionSpans: "nope" }), []);
  assert.deepEqual(externalMentionSpansOf({
    externalMentionSpans: [
      { id: "p", label: "+slack:a", start: 0, end: 8 },
      { id: "p", label: "+slack:a", start: 5, end: 5 },
      { id: "", label: "+slack:a", start: 0, end: 8 },
      { id: "p", label: "", start: 0, end: 8 },
      { id: "p", label: "+slack:a", start: -1, end: 8 },
    ],
  }), [{ id: "p", label: "+slack:a", start: 0, end: 8 }]);
});
