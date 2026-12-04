import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { cleanup, render } from "@testing-library/react";
import MarkdownContent from "../../../components/markdown/MarkdownContent";
import { MESSAGE_MARKDOWN_REHYPE_PLUGINS } from "../../../components/message/messageMarkdownSecurity";
import { LIVE_MARKDOWN_REMARK_PLUGINS, liveMarkdownSpans } from "../liveMarkdownSpans";
import type { LiveMarkdownSpan, SourceRange } from "../liveMarkdownSpans";
import { LIVE_MARKDOWN_CORPUS } from "./fixtures/liveMarkdownCorpus";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

// #triage:#671, Tenny's condition 3 (#triage:#668): every sample of the shared
// corpus goes through the editor's drawing and the message renderer; the
// editor never draws a format the message does not show ("under-render
// rather than render wrong"), and draws all of it on the "same" samples.

type Format = string;

const squash = (text: string) => text.replace(/\s+/g, "");

/** The formats the message shows, as `kind:detail:text`. */
function renderedFormats(source: string): { formats: Format[]; text: string } {
  const { container } = render(
    <TestIntlProvider>
      <MarkdownContent source={source} density="compact" remarkPlugins={LIVE_MARKDOWN_REMARK_PLUGINS} rehypePlugins={MESSAGE_MARKDOWN_REHYPE_PLUGINS} />
    </TestIntlProvider>,
  );
  const formats: Format[] = [];
  const inline: Record<string, string> = { STRONG: "strong", B: "strong", EM: "emphasis", I: "emphasis", DEL: "delete", S: "delete", A: "link" };
  for (const el of container.querySelectorAll("*")) {
    const text = squash(el.textContent ?? "");
    // A link the sanitizer took the address from reads as text.
    if (el.tagName === "A" && !el.getAttribute("href")) continue;
    if (inline[el.tagName]) formats.push(`${inline[el.tagName]}::${text}`);
    else if (el.tagName === "CODE" && !el.closest("pre")) formats.push(`inlineCode::${text}`);
    else if (/^H[1-6]$/.test(el.tagName)) formats.push(`heading:${el.tagName[1]}:${text}`);
    else if (el.tagName === "BLOCKQUOTE" && !el.parentElement?.closest("blockquote")) formats.push(`quote::${text}`);
    else if (el.tagName === "LI") {
      const list = el.parentElement!;
      const ordered = list.tagName === "OL";
      const number = ordered ? Number(list.getAttribute("start") ?? "1") + Array.from(list.children).indexOf(el) : 0;
      formats.push(`listMarker:${ordered ? number : "bullet"}:`);
    } else if (el.tagName === "PRE") formats.push(`codeBlock::${squash(el.querySelector("code")?.textContent ?? el.textContent ?? "")}`);
  }
  const text = squash(container.textContent ?? "");
  cleanup();
  return { formats, text };
}

/** `source` from..to without the hidden ranges (as the editor shows it with the caret elsewhere). */
function visible(source: string, from: number, to: number, hiddenRanges: readonly SourceRange[]): string {
  let out = "";
  for (let at = from; at < to; at += 1) {
    if (!hiddenRanges.some((range) => at >= range.from && at < range.to)) out += source[at];
  }
  return squash(out);
}

/** The formats the editor draws, in the same shape, and the text it shows with every mark hidden. */
function editorFormats(source: string): { formats: Format[]; text: string } {
  const spans = liveMarkdownSpans(source);
  const hiddenRanges: SourceRange[] = spans.flatMap((span: LiveMarkdownSpan) => {
    switch (span.kind) {
      case "inline": return span.marks;
      case "heading":
      case "quoteLine":
      case "listMarker": return [span.mark];
      case "codeBlock": return span.fences;
    }
  });
  const formats: Format[] = [];
  const quoteLines: string[] = [];
  const flushQuote = () => {
    if (quoteLines.length) formats.push(`quote::${quoteLines.join("")}`);
    quoteLines.length = 0;
  };
  let lastQuoteEnd = -1;
  for (const span of spans) {
    if (span.kind !== "quoteLine" && quoteLines.length && span.from > lastQuoteEnd) flushQuote();
    switch (span.kind) {
      case "inline":
        formats.push(`${span.style}::${visible(source, span.from, span.to, hiddenRanges)}`);
        break;
      case "heading":
        formats.push(`heading:${span.depth}:${visible(source, span.from, span.to, hiddenRanges)}`);
        break;
      case "quoteLine":
        if (span.from > lastQuoteEnd + 1) flushQuote();
        quoteLines.push(visible(source, span.from, span.to, hiddenRanges));
        lastQuoteEnd = span.to;
        break;
      case "listMarker":
        formats.push(`listMarker:${span.ordered ? span.number : "bullet"}:`);
        break;
      case "codeBlock":
        formats.push(`codeBlock::${visible(source, span.from, span.to, hiddenRanges)}`);
        break;
    }
  }
  flushQuote();
  return { formats, text: visible(source, 0, source.length, hiddenRanges) };
}

function missingFrom(all: readonly Format[], part: readonly Format[]): Format[] {
  const left = [...all];
  const missing: Format[] = [];
  for (const format of part) {
    const at = left.indexOf(format);
    if (at < 0) missing.push(format);
    else left.splice(at, 1);
  }
  return missing;
}

for (const sample of LIVE_MARKDOWN_CORPUS) {
  test(`corpus: ${sample.name} (${sample.draws})`, () => {
    const message = renderedFormats(sample.source);
    const editor = editorFormats(sample.source);
    assert.deepEqual(missingFrom(message.formats, editor.formats), [], `the editor draws what the message does not: ${JSON.stringify(sample.source)}`);
    if (sample.draws === "same") {
      assert.deepEqual(missingFrom(editor.formats, message.formats), [], `the editor draws less than the message: ${JSON.stringify(sample.source)}`);
      assert.equal(editor.text, message.text, `the editor shows other text than the message: ${JSON.stringify(sample.source)}`);
    } else {
      assert.ok(missingFrom(editor.formats, message.formats).length > 0 || editor.text !== message.text, `marked "less" but drawn the same: ${JSON.stringify(sample.source)}`);
    }
  });
}
