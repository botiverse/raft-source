/**
 * Rich content pasted into the live Markdown editor becomes the Markdown a
 * message renders (Kirby, #triage:#668 msg b7a3e2cb): bold, italic,
 * strikethrough, links, lists, code, quotes, headings and tables (messages
 * draw GFM tables); colours, fonts, sizes and everything else are dropped to
 * their text. The marks are the ones the format tools write (`**`, `_`, `- `,
 * fenced code), so pasted and typed text look the same in the source.
 * Editors that say bold, italic and strikethrough in a style rather than a
 * tag (Google Docs: `<span style="font-weight:700">`) get the same marks, and
 * a list is written as one typed: `- item`, one line per item (#triage:#673).
 * ⌘⇧V / Ctrl+Shift+V pastes the plain text instead (liveMarkdownEditor.ts).
 */
import TurndownService from "turndown";
import { gfm } from "./turndownPluginGfm";

let service: TurndownService | null = null;

const BOLD_WEIGHT = /font-weight\s*:\s*(bold|bolder|[6-9]00)\b/i;
const NORMAL_WEIGHT = /font-weight\s*:\s*(normal|lighter|[1-5]00)\b/i;
const ITALIC = /font-style\s*:\s*(italic|oblique)\b/i;
const LINE_THROUGH = /text-decoration(-line)?\s*:[^;]*\bline-through\b/i;

type Emphasis = "bold" | "italic" | "strike";

/** The emphasis an element itself gives its text, by tag or by style. */
function emphasisOf(element: Element, emphasis: Emphasis): boolean {
  const style = element.getAttribute("style") ?? "";
  const tag = element.nodeName;
  switch (emphasis) {
    case "bold":
      return BOLD_WEIGHT.test(style) || /^(STRONG|TH|H[1-6])$/.test(tag) || (tag === "B" && !NORMAL_WEIGHT.test(style));
    case "italic":
      return ITALIC.test(style) || /^(EM|I|CITE)$/.test(tag);
    case "strike":
      return LINE_THROUGH.test(style) || /^(S|DEL|STRIKE)$/.test(tag);
  }
}

/** The emphasis a span's style adds that nothing around it already gives (a heading is bold already). */
function styledEmphasis(span: Element): Emphasis[] {
  return (["bold", "italic", "strike"] as const).filter((emphasis) => {
    if (!emphasisOf(span, emphasis)) return false;
    for (let around = span.parentElement; around; around = around.parentElement) {
      if (emphasisOf(around, emphasis)) return false;
    }
    return true;
  });
}

/** The marks a styled span right beside another writes (outermost first). */
function runMarks(side: Node | null): string[] {
  if (side?.nodeName !== "SPAN" || !side.textContent?.trim()) return [];
  return styledEmphasis(side as Element).map((emphasis) => MARKS[emphasis]);
}

/** How many outer marks two neighbouring spans share, in order. */
function sharedOuterMarks(marks: readonly string[], beside: readonly string[]): number {
  let shared = 0;
  while (shared < marks.length && marks[shared] === beside[shared]) shared += 1;
  return shared;
}

const MARKS: Record<Emphasis, string> = { bold: "**", italic: "_", strike: "~~" };

/** A list item's marker as one types it: `- ` or `3. `. */
function listMarker(item: Element): string {
  const list = item.parentElement;
  if (list?.nodeName !== "OL") return "- ";
  const start = Number.parseInt(list.getAttribute("start") ?? "", 10);
  const index = Array.from(list.children).filter((child) => child.nodeName === "LI").indexOf(item);
  return `${(Number.isFinite(start) ? start : 1) + index}. `;
}

/** text's lines after the first indented by width, blank lines left empty. */
function indentContinuation(text: string, width: number): string {
  const indent = " ".repeat(width);
  return text.split("\n").map((line, index) => (index === 0 || !line ? line : `${indent}${line}`)).join("\n");
}

const BLOCK_TAGS = /^(P|DIV|UL|OL|LI|H[1-6]|BLOCKQUOTE|PRE|TABLE|HR)$/;

const trimNewlines = (text: string) => text.replace(/^\n+/, "").replace(/\n+$/, "");

function turndown(): TurndownService {
  if (service) return service;
  service = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    fence: "```",
    emDelimiter: "_",
    strongDelimiter: "**",
    linkStyle: "inlined",
    hr: "---",
  });
  service.use(gfm);
  // Things a message does not draw from pasted content: their text, or nothing.
  service.remove(["script", "style", "noscript", "template", "head", "title", "meta", "link"]);
  service.addRule("imageAsText", { filter: "img", replacement: (_content, node) => (node as HTMLImageElement).alt || "" });
  // Google Docs wraps the whole paste in <b style="font-weight:normal">: not bold.
  service.addRule("notReallyBold", {
    filter: (node) => node.nodeName === "B" && NORMAL_WEIGHT.test(node.getAttribute("style") ?? ""),
    replacement: (content) => content,
  });
  // Google Docs' empty paragraph between blocks: Markdown has no second blank line to write.
  service.addRule("breakBetweenBlocks", {
    filter: (node) => node.nodeName === "BR" && [node.previousSibling, node.nextSibling].some((side) => side !== null && BLOCK_TAGS.test(side.nodeName)),
    replacement: () => "",
  });
  service.addRule("styledEmphasis", {
    filter: (node) => node.nodeName === "SPAN" && styledEmphasis(node).length > 0,
    replacement: (content, node) => {
      if (!content.trim()) return content;
      // Google Docs starts a new span at any change of style (a colour, a
      // link): the outer marks spans beside each other share stay open across
      // them (`**Bold****text**` would show its asterisks); the rest close
      // inside, so the marks always nest.
      const marks = styledEmphasis(node as Element).map((emphasis) => MARKS[emphasis]);
      const sharedBefore = sharedOuterMarks(marks, runMarks(node.previousSibling));
      const sharedAfter = sharedOuterMarks(marks, runMarks(node.nextSibling));
      return `${marks.slice(sharedBefore).join("")}${content}${marks.slice(sharedAfter).reverse().join("")}`;
    },
  });
  // The format bar's strikethrough, not the GFM plugin's single `~`.
  service.addRule("strikethrough", {
    filter: (node) => /^(DEL|S|STRIKE)$/.test(node.nodeName),
    replacement: (content) => (content.trim() ? `~~${content}~~` : content),
  });
  // One line per item, the marker as typed: an item's own paragraph (Google
  // Docs puts each in a <p>) makes no blank line around it.
  service.addRule("listItem", {
    filter: "li",
    replacement: (content, node) => {
      const marker = listMarker(node as Element);
      return `${marker}${indentContinuation(trimNewlines(content), marker.length)}${node.nextSibling ? "\n" : ""}`;
    },
  });
  // Google Docs nests a list in the list itself, after the item it belongs to.
  service.addRule("listInList", {
    filter: (node) => (node.nodeName === "UL" || node.nodeName === "OL") && /^(UL|OL)$/.test(node.parentNode?.nodeName ?? ""),
    replacement: (content, node) => {
      let owner = node.previousElementSibling;
      while (owner && owner.nodeName !== "LI") owner = owner.previousElementSibling;
      const width = owner ? listMarker(owner).length : 2;
      return `\n${" ".repeat(width)}${indentContinuation(trimNewlines(content), width)}\n`;
    },
  });
  return service;
}

/** The Markdown for pasted HTML, or "" when it carries no text. */
export function pastedMarkdown(html: string): string {
  const markdown = turndown().turndown(html).replace(/\r\n?/g, "\n").replace(/ /g, " ");
  return markdown.replace(/\n{3,}/g, "\n\n").trim();
}
