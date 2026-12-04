/**
 * What the live Markdown editor draws (#triage:#671): the formatted spans of a
 * composer's Markdown source, read from the tree the message renderer itself
 * parses (the same remark plugins, the same repairs), so the editor draws
 * what the sent message will show and nothing it would not (Tenny's
 * condition 3 in #triage:#668: under-render rather than render wrong).
 *
 * A span is drawn only when the source around it is exactly the syntax it
 * stands for (`**` around bold, `# ` before a heading, ...). Anything else the
 * renderer made of the source (a repaired span, a bare URL, math, a table, a
 * setext heading, a task list's box) stays plain source in the editor.
 * Offsets are UTF-16 indexes into the source.
 */
import type { Nodes, Parent, Root } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { Pluggable } from "unified";
import type { VFile } from "vfile";
import { MARKDOWN_HREF_PROTOCOLS } from "../../components/markdown/markdownSanitizeSchema";
import { remarkDisableIndentedCode } from "../../components/markdown/remarkDisableIndentedCode";
import { messageMarkdownRemarkPlugins } from "../../components/message/messageMarkdownSecurity";
import { repairGeneratedMarkdown, unwrapDmKindStrikethrough } from "../../components/message/repairGeneratedMarkdown";

export interface SourceRange {
  from: number;
  to: number;
}

export type InlineStyle = "strong" | "emphasis" | "delete" | "inlineCode" | "link";

export type LiveMarkdownSpan =
  /** Bold, italic, strikethrough, code, a link: its marks show while the caret is in it. */
  | { kind: "inline"; style: InlineStyle; from: number; to: number; marks: SourceRange[] }
  /** `#`..`######`: the mark (with its space) shows while the caret is on the line. */
  | { kind: "heading"; depth: number; from: number; to: number; mark: SourceRange }
  /** One line of a block quote: its `>` (with its space) shows while the caret is on the line. */
  | { kind: "quoteLine"; from: number; to: number; mark: SourceRange }
  /** A list item's marker, always drawn as the bullet or the number the message shows. */
  | { kind: "listMarker"; ordered: boolean; number: number; from: number; to: number; mark: SourceRange }
  /** A fenced code block: its fence lines show while the caret is in the block. */
  | { kind: "codeBlock"; from: number; to: number; fences: SourceRange[] };

// The message body's pipeline (MessageMarkdownBody: compact density, the
// message plugins) with the repairs its refs plugin runs, without the refs
// themselves: a ref is drawn from the tree as text, which the editor leaves
// as source.
const messageRepairs: Pluggable = () => (tree: Root, file: VFile) => {
  repairGeneratedMarkdown(tree, file);
  unwrapDmKindStrikethrough(tree, file);
};
/** The message body's remark plugins as the editor parses with them (MarkdownContent's compact density adds remarkDisableIndentedCode). */
export const LIVE_MARKDOWN_REMARK_PLUGINS = messageMarkdownRemarkPlugins(messageRepairs);
const processor = unified()
  .use(remarkParse)
  .use([remarkDisableIndentedCode, ...LIVE_MARKDOWN_REMARK_PLUGINS]);

/** The tree a message with this source renders from. */
export function parseMessageMarkdown(source: string): Root {
  return processor.runSync(processor.parse(source), source) as Root;
}

const INLINE_MARKS: Partial<Record<InlineStyle, { open: RegExp; close: RegExp }>> = {
  strong: { open: /^(\*\*|__)$/, close: /^(\*\*|__)$/ },
  emphasis: { open: /^[*_]$/, close: /^[*_]$/ },
  delete: { open: /^~~?$/, close: /^~~?$/ },
  link: { open: /^\[$/, close: /^\]\([^\n]*\)$/ },
};

function offsets(node: Nodes): SourceRange | null {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  return from === undefined || to === undefined || to <= from ? null : { from, to };
}

function isParent(node: Nodes): node is Nodes & Parent {
  return Array.isArray((node as Parent).children);
}

/** The marks around a span with children: from its start to its first child, from its last child to its end. */
function wrappingMarks(source: string, node: Nodes & Parent, range: SourceRange, style: InlineStyle): SourceRange[] | null {
  const rule = INLINE_MARKS[style];
  const first = node.children[0] ? offsets(node.children[0]) : null;
  const last = node.children.at(-1) ? offsets(node.children.at(-1)!) : null;
  if (!rule || !first || !last) return null;
  const open = { from: range.from, to: first.from };
  const close = { from: last.to, to: range.to };
  if (!rule.open.test(source.slice(open.from, open.to)) || !rule.close.test(source.slice(close.from, close.to))) return null;
  return [open, close];
}

/** `` `code` `` / ``` `` a ` b `` ```: the two backtick runs, with the one space CommonMark strips inside each. */
function codeMarks(source: string, range: SourceRange, value: string): SourceRange[] | null {
  const text = source.slice(range.from, range.to);
  const ticks = /^`+/.exec(text)?.[0].length ?? 0;
  if (!ticks || !text.endsWith("`".repeat(ticks)) || text.length < ticks * 2) return null;
  let innerFrom = range.from + ticks;
  let innerTo = range.to - ticks;
  const inner = source.slice(innerFrom, innerTo);
  if (inner.length > 2 && inner.startsWith(" ") && inner.endsWith(" ") && inner.trim()) {
    innerFrom += 1;
    innerTo -= 1;
  }
  // A code span across lines reads its line breaks as spaces: not the source, so left as it is.
  if (source.slice(innerFrom, innerTo) !== value) return null;
  return [{ from: range.from, to: innerFrom }, { from: innerTo, to: range.to }];
}

/** Whether the message keeps the link's address (the sanitize schema's schemes, or none): `javascript:` and the like are not links there. */
function isSafeUrl(url: string): boolean {
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url.trim())?.[1]?.toLowerCase();
  return scheme === undefined || MARKDOWN_HREF_PROTOCOLS.includes(scheme);
}

function containsCode(node: Nodes): boolean {
  return node.type === "code" || (isParent(node) && node.children.some((child) => containsCode(child as Nodes)));
}

function lineStart(source: string, at: number): number {
  return source.lastIndexOf("\n", at - 1) + 1;
}

function lineEnd(source: string, at: number): number {
  const end = source.indexOf("\n", at);
  return end < 0 ? source.length : end;
}

/** The spans to draw for `source`, in source order. */
export function liveMarkdownSpans(source: string, tree: Root = parseMessageMarkdown(source)): LiveMarkdownSpan[] {
  const spans: LiveMarkdownSpan[] = [];
  // `list`: the list whose items are being visited; `inQuote`: inside a block quote, whose lines carry every `>` already.
  const visit = (node: Nodes, list: { ordered: boolean; start: number } | null, inQuote: boolean, index: number) => {
    const range = offsets(node);
    switch (node.type) {
      case "strong":
      case "emphasis":
      case "delete":
      case "link": {
        const marks = range && (node.type !== "link" || isSafeUrl(node.url)) && wrappingMarks(source, node, range, node.type);
        if (range && marks) spans.push({ kind: "inline", style: node.type, from: range.from, to: range.to, marks });
        break;
      }
      case "inlineCode": {
        const marks = range && codeMarks(source, range, node.value);
        if (range && marks) spans.push({ kind: "inline", style: "inlineCode", from: range.from, to: range.to, marks });
        return;
      }
      case "heading": {
        const mark = range && /^#{1,6}(?:[ \t]+|$)/.exec(source.slice(range.from, lineEnd(source, range.from)))?.[0];
        if (range && mark && mark.trimEnd().length === node.depth) {
          spans.push({ kind: "heading", depth: node.depth, from: range.from, to: range.to, mark: { from: range.from, to: range.from + mark.length } });
        }
        break;
      }
      case "blockquote": {
        if (!range || inQuote) break;
        // A fence inside a quote carries the quote's marks on its lines: the whole quote stays source.
        if (containsCode(node)) return;
        for (let at = lineStart(source, range.from); at < range.to; at = lineEnd(source, at) + 1) {
          const end = lineEnd(source, at);
          const mark = /^(?: {0,3}>[ \t]?)+/.exec(source.slice(at, end))?.[0];
          if (mark) spans.push({ kind: "quoteLine", from: at, to: end, mark: { from: at, to: at + mark.length } });
        }
        break;
      }
      case "listItem": {
        if (!range || !list) break;
        const marker = /^([*+-]|\d{1,9}[.)])(?:[ \t]+|$)/.exec(source.slice(range.from, lineEnd(source, range.from)));
        const ordered = marker ? /\d/.test(marker[1]!) : false;
        // A task item's box is not a marker the editor draws: its line stays source.
        if (marker && ordered === list.ordered && typeof node.checked !== "boolean") {
          spans.push({
            kind: "listMarker",
            ordered,
            number: list.start + index,
            from: range.from,
            to: range.to,
            mark: { from: range.from, to: range.from + marker[0].length },
          });
        }
        break;
      }
      case "code": {
        if (!range) return;
        const firstEnd = lineEnd(source, range.from);
        const opening = source.slice(range.from, firstEnd);
        const fence = /^ {0,3}(`{3,}|~{3,})/.exec(opening)?.[1];
        if (!fence) return;
        const fences = [{ from: range.from, to: firstEnd }];
        const lastStart = lineStart(source, range.to);
        if (lastStart > range.from && new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`).test(source.slice(lastStart, range.to))) {
          fences.push({ from: lastStart, to: range.to });
        }
        spans.push({ kind: "codeBlock", from: range.from, to: range.to, fences });
        return;
      }
      // Drawn by the message as something the editor does not draw: left as source, inside too.
      case "table":
      case "math":
      case "inlineMath":
      case "html":
        return;
      default:
        break;
    }
    if (!isParent(node)) return;
    const items = node.type === "list" ? { ordered: node.ordered === true, start: node.start ?? 1 } : null;
    const quoted = inQuote || node.type === "blockquote";
    node.children.forEach((child, childIndex) => visit(child as Nodes, items, quoted, childIndex));
  };
  visit(tree, null, false, 0);
  return spans.sort((a, b) => a.from - b.from || b.to - a.to);
}
