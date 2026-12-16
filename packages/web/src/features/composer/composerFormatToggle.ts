/**
 * The format bar's inline tools and their shortcuts as toggles (Kirby, raft
 * design): bold, italic, strikethrough, code and link take their format off
 * where the text already has it and put it on where it has not, in the
 * textarea and the live Markdown editor alike: both run this one function on
 * the field's text through `ComposerField`, so the same keys and buttons make
 * the same text.
 *
 * What counts as formatted is what the message will show: the spans come from
 * the message renderer's own parse (liveMarkdownSpans.ts, the tree the live
 * editor draws from), so `**bold**` is never italic, a `*` inside code is
 * text, and a span the renderer would not draw is not one here either.
 *
 * The rules, for a selection:
 *  - Each line of it is a piece of its own, less its list (and task box),
 *    quote or heading marker and the spaces at its ends. Lines of fenced code
 *    (in a quote too) or display math are left out; in a table only a
 *    selection inside one cell of one row counts (never a delimiter row), and
 *    formats inside a cell are read from the cell. Nothing left: no change.
 *  - A piece never cuts another span in two: it widens to a span it only
 *    partly covers, or whose marks it touches, and to inline code it is
 *    inside (code is one unit for the other tools: they format it whole), and
 *    to inline math it touches (one unit for every tool).
 *  - Every piece already in the format (inside a span of it, marks selected
 *    or not): the format comes off the pieces, and stays on the rest of the
 *    span (`**hello world**`, `world` → `**hello** world`). A link comes off
 *    whole, to its text: its address goes (one Undo brings it back).
 *  - Otherwise the format goes on each piece not yet in it, absorbing the
 *    spans of it the piece overlaps or touches (`a **b** c` → `**a b c**`,
 *    `foo` + `**bar**` → `**foobar**`: no marks inside; only spaces between
 *    two spans join them); a link keeps the
 *    address of the first link it absorbs. Where the new marks would not read
 *    as the format, the selection grows to the whole word, else no change
 *    (composerFormatToggleEdit).
 *  - The selection ends on the formatted (or freed) text.
 * With nothing selected:
 *  - Between an empty pair (`**|**`, or the `*|*` italic writes at the end of
 *    bold text, `**ab*|***`): the pair goes.
 *  - At the end or the start of a span's text (`**word|**`, `**|word**`): the
 *    caret steps out past that mark (Docs, Slack); just outside a span
 *    (`**word**|`, `|**word**`), it steps in. No text changes: two presses
 *    swing out and in.
 *  - In inline code (for another tool) or inline math: as if it were selected.
 *  - Elsewhere in a span of the format: the whole span comes off (Google
 *    Docs, Typora: a pressed button presses off).
 *  - Otherwise the pair goes in with the caret between, as before.
 * Italic is written `_`, or `*` where a letter or digit touches the outside
 * of a mark (`_` cannot open or close there: `foo_bar_` is not italic);
 * `*italic*` and `_italic_` both count as italic.
 */
import { COMPOSER_INLINE_TOOLS } from "./composerMarkdown";
import type { ComposerInlineToolId, ComposerMarkdownEdit } from "./composerMarkdown";
import type { ComposerEditMode, ComposerField } from "./composerField";
import type { Nodes, Root, RootContent } from "mdast";
import { liveMarkdownSpans, parseMessageMarkdown } from "./liveMarkdownSpans";
import type { InlineStyle, SourceRange } from "./liveMarkdownSpans";

const TOOL_STYLE: Readonly<Record<ComposerInlineToolId, InlineStyle>> = {
  bold: "strong",
  italic: "emphasis",
  strikethrough: "delete",
  code: "inlineCode",
  link: "link",
};

const TOOL_IDS = Object.keys(TOOL_STYLE) as ComposerInlineToolId[];

interface FormatSpan {
  style: InlineStyle;
  from: number;
  to: number;
  /** The opening and closing marks; the text between is the span's inner text. */
  open: SourceRange;
  close: SourceRange;
}

interface FormatMap {
  spans: FormatSpan[];
  /** Fenced code and display math, also inside a quote: their lines are never formatted. */
  codeBlocks: SourceRange[];
  /** Inline math: one unit, formatted whole, never inside. */
  atoms: SourceRange[];
  tables: SourceRange[];
}

// A few texts (two composers on a screen do not evict each other): the bar asks again on every caret move.
const CACHE_SIZE = 4;
const cache = new Map<string, FormatMap>();

function nodeRange(node: Nodes): SourceRange | null {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  return from === undefined || to === undefined ? null : { from, to };
}

function collectSpans(value: string, tree: Root, spans: FormatSpan[]) {
  for (const span of liveMarkdownSpans(value, tree)) {
    if (span.kind !== "inline" || span.marks.length !== 2) continue;
    const [open, close] = span.marks as [SourceRange, SourceRange];
    spans.push({ style: span.style, from: span.from, to: span.to, open, close });
  }
}

function formatMap(value: string): FormatMap {
  const hit = cache.get(value);
  if (hit) {
    cache.delete(value);
    cache.set(value, hit);
    return hit;
  }
  const tree = parseMessageMarkdown(value);
  const map: FormatMap = { spans: [], codeBlocks: [], atoms: [], tables: [] };
  collectSpans(value, tree, map.spans);
  const visit = (node: Nodes) => {
    const range = nodeRange(node);
    if (range && (node.type === "code" || node.type === "math")) map.codeBlocks.push(range);
    if (range && node.type === "inlineMath") map.atoms.push(range);
    if (range && node.type === "table") map.tables.push(range);
    // The drawing leaves a table as source; its cells' spans still count here.
    if (node.type === "tableCell") collectSpans(value, { type: "root", children: node.children as RootContent[] }, map.spans);
    if ("children" in node) for (const child of node.children) visit(child as Nodes);
  };
  visit(tree);
  map.spans.sort((a, b) => a.from - b.from || b.to - a.to);
  cache.set(value, map);
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return map;
}

interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

/** Sorted by position, an insertion before a deletion that starts where it is. */
function sortEdits(edits: TextEdit[]): TextEdit[] {
  return [...edits].sort((a, b) => a.from - b.from || (a.to - a.from) - (b.to - b.from));
}

/** Where `pos` of the text before `edits` is after them; at an insertion, before it (`assoc` < 0) or after it. */
function mapPos(edits: readonly TextEdit[], pos: number, assoc: -1 | 1): number {
  let delta = 0;
  for (const edit of edits) {
    if (pos < edit.from) break;
    if (edit.from === edit.to) {
      if (pos === edit.from && assoc < 0) break;
      delta += edit.insert.length;
      continue;
    }
    if (pos < edit.to) return edit.from + delta + (assoc > 0 && pos > edit.from ? edit.insert.length : 0);
    delta += edit.insert.length - (edit.to - edit.from);
  }
  return pos + delta;
}

function toMarkdownEdit(value: string, edits: TextEdit[], selection: SourceRange, caret: boolean): ComposerMarkdownEdit | null {
  if (edits.length === 0) return null;
  const sorted = sortEdits(edits);
  const start = sorted[0]!.from;
  const end = Math.max(...sorted.map((edit) => edit.to));
  let text = "";
  let at = start;
  for (const edit of sorted) {
    text += value.slice(at, edit.from) + edit.insert;
    at = edit.to;
  }
  text += value.slice(at, end);
  const selectionStart = mapPos(sorted, selection.from, caret ? -1 : 1);
  const selectionEnd = caret ? selectionStart : Math.max(selectionStart, mapPos(sorted, selection.to, -1));
  return { start, end, text, selectionStart, selectionEnd };
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

/** The tool's marks for a span from `from` to `to`: italic as `*` where `_` would not work (a letter or digit outside it). */
function marksFor(value: string, from: number, to: number, open: string, close: string): [string, string] {
  if (!open.startsWith("_")) return [open, close];
  if (!WORD_CHAR.test(value[from - 1] ?? "") && !WORD_CHAR.test(value[to] ?? "")) return [open, close];
  return [open.replaceAll("_", "*"), close.replaceAll("_", "*")];
}

// Quote marks, a list marker (and a task item's box), a heading's `#`s.
const BLOCK_PREFIX = /^(?:[ \t]*(?:>[ \t]?|(?:[*+-]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+))*/;

const TABLE_DELIMITER_ROW = /^[ \t]*\|?(?:[ \t]*:?-+:?[ \t]*\|?)+[ \t]*$/;

/**
 * The selection's pieces: one per line, less block markers and the spaces at its ends. None in a fenced code
 * block or display math; in a table, only a selection within one cell of one row.
 */
function selectionPieces(value: string, start: number, end: number, map: FormatMap): SourceRange[] {
  const pieces: SourceRange[] = [];
  const firstLine = value.lastIndexOf("\n", start - 1) + 1;
  const oneLine = value.indexOf("\n", start) < 0 || value.indexOf("\n", start) >= end;
  let lineStart = firstLine;
  while (lineStart <= end) {
    const newline = value.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? value.length : newline;
    const touches = (block: SourceRange) => block.from <= lineEnd && block.to >= lineStart;
    const inCode = map.codeBlocks.some(touches);
    const inTable = map.tables.some(touches);
    const delimiterRow = inTable && TABLE_DELIMITER_ROW.test(value.slice(lineStart, lineEnd));
    if (!inCode && !delimiterRow && (!inTable || oneLine)) {
      let from = Math.max(start, lineStart + (inTable ? 0 : BLOCK_PREFIX.exec(value.slice(lineStart, lineEnd))?.[0].length ?? 0));
      let to = Math.min(end, lineEnd);
      while (from < to && /\s/.test(value[from]!)) from += 1;
      while (to > from && /\s/.test(value[to - 1]!)) to -= 1;
      // A table's piece stays inside one cell: across an unescaped `|` it would
      // break the row (no lookbehind: Safari < 16.4 cannot parse one).
      if (from < to && !(inTable && /(?:^|[^\\])\|/.test(value.slice(from, to)))) pieces.push({ from, to });
    }
    if (newline < 0) break;
    lineStart = newline + 1;
  }
  return pieces;
}

const contains = (outer: SourceRange, inner: SourceRange) => outer.from <= inner.from && inner.to <= outer.to;
const insideInner = (span: FormatSpan, range: SourceRange) => span.open.to <= range.from && range.to <= span.close.from;

/**
 * `range` widened so it cuts no span: to a span it partly covers or whose marks it touches, and (for a tool
 * other than code) to inline code it is in, and to inline math it touches. `except`: the span a piece comes out of, left as it is; the spans
 * inside it around the piece are taken whole.
 */
function widen(range: SourceRange, map: FormatMap, style: InlineStyle, except?: FormatSpan): SourceRange {
  const { spans } = map;
  let { from, to } = range;
  const within = except && { from: except.open.to, to: except.close.from };
  for (let changed = true; changed;) {
    changed = false;
    for (const atom of map.atoms) {
      if (atom.to <= from || atom.from >= to || contains({ from, to }, atom)) continue;
      from = Math.min(from, atom.from);
      to = Math.max(to, atom.to);
      changed = true;
    }
    for (const span of spans) {
      if (span === except || span.to <= from || span.from >= to || contains({ from, to }, span)) continue;
      const enclosing = contains(span, { from, to });
      // Coming out of `except`, a piece takes with it the spans around it inside `except` (`_a **b** c_`: `**b**`).
      const nested = within !== undefined && contains(within, span);
      if (enclosing && !nested && insideInner(span, { from, to }) && !(span.style === "inlineCode" && style !== "inlineCode")) continue;
      from = Math.min(from, span.from);
      to = Math.max(to, span.to);
      changed = true;
    }
  }
  return { from, to };
}

/** The widest span of `style` around `range`. */
function outermost(spans: readonly FormatSpan[], style: InlineStyle, range: SourceRange): FormatSpan | undefined {
  let found: FormatSpan | undefined;
  for (const span of spans) {
    if (span.style === style && contains(span, range) && (!found || contains(span, found))) found = span;
  }
  return found;
}

/** The innermost span of `style` the caret is inside (not at its outer edges). */
function innermostAround(spans: readonly FormatSpan[], style: InlineStyle, caret: number): FormatSpan | undefined {
  let found: FormatSpan | undefined;
  for (const span of spans) {
    if (span.style === style && span.from < caret && caret < span.to && (!found || contains(found, span))) found = span;
  }
  return found;
}

function mergeRanges(ranges: SourceRange[]): SourceRange[] {
  const sorted = [...ranges].sort((a, b) => a.from - b.from);
  const merged: SourceRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.from <= last.to) last.to = Math.max(last.to, range.to);
    else merged.push({ ...range });
  }
  return merged;
}

/** The format off `pieces` of `span` (inside its inner text): the rest of the span keeps it. A link comes off whole. */
function removeEdits(value: string, span: FormatSpan, pieces: readonly SourceRange[], kept: SourceRange[] = []): TextEdit[] {
  const edits: TextEdit[] = [{ from: span.open.from, to: span.open.to, insert: "" }, { from: span.close.from, to: span.close.to, insert: "" }];
  if (span.style === "link") return edits;
  const open = value.slice(span.open.from, span.open.to);
  const close = value.slice(span.close.from, span.close.to);
  let keptFrom = span.open.to;
  const keep = (from: number, to: number) => {
    let start = from;
    let end = to;
    while (start < end && /\s/.test(value[start]!)) start += 1;
    while (end > start && /\s/.test(value[end - 1]!)) end -= 1;
    if (start >= end) return;
    // Where the kept text meets the span's edge, what is outside the span is its neighbour.
    const before = start === span.open.to ? span.from : start;
    const after = end === span.close.from ? span.to : end;
    const [o, c] = marksFor(value, before, after, open, close);
    edits.push({ from: start, to: start, insert: o }, { from: end, to: end, insert: c });
    kept.push({ from: start, to: end });
  };
  for (const piece of pieces) {
    keep(keptFrom, piece.from);
    keptFrom = piece.to;
  }
  keep(keptFrom, span.close.from);
  return edits;
}

type FormatPlan =
  | { kind: "pair"; edits: TextEdit[]; caret: number }
  /** The caret steps over a closing mark, out of the format (`inside`) or into it: no text changes. */
  | { kind: "move"; caret: number; inside: boolean }
  /** `removed`: the text the format comes off; `kept`: the text that keeps it, in marks of its own. */
  | { kind: "remove"; edits: TextEdit[]; selection: SourceRange; caret: boolean; removed: SourceRange[]; kept: SourceRange[] }
  | { kind: "apply"; edits: TextEdit[]; selection: SourceRange; caret: boolean; targets: SourceRange[] }
  | { kind: "insert" }
  /** A selection of nothing to format: spaces, code block or table structure. */
  | { kind: "nothing" };
function emptyPair(value: string, caret: number, tool: ComposerInlineToolId): SourceRange | null {
  const { before, after } = COMPOSER_INLINE_TOOLS[tool];
  if (tool === "link") {
    const close = /^\]\([^\s()]*\)/.exec(value.slice(caret))?.[0];
    return value[caret - 1] === "[" && close ? { from: caret - 1, to: caret + close.length } : null;
  }
  const candidates = tool === "italic" ? ["_", "*"] : tool === "bold" ? ["**", "__"] : [before];
  for (const mark of candidates) {
    const from = caret - mark.length;
    const to = caret + after.length;
    if (value.slice(from, caret) !== mark || value.slice(caret, to) !== mark) continue;
    // `**|**` is bold's pair, not italic's; `**ab*|***` is italic's (what it wrote at the end of bold text).
    if (tool === "italic" && value[from - 1] === mark && value[to] === mark) continue;
    return { from, to };
  }
  return null;
}


/** An inline code span (for another tool) or inline math the caret is inside: formatted whole. */
function atomAround(map: FormatMap, style: InlineStyle, caret: number): SourceRange | undefined {
  const code = style === "inlineCode" ? undefined : innermostAround(map.spans, "inlineCode", caret);
  return code ? { from: code.from, to: code.to } : map.atoms.find((atom) => atom.from < caret && caret < atom.to);
}

interface PlanOptions {
  /** Off the whole span around each piece, not only the piece. */
  whole?: boolean;
  /** Italic as `*`, where `_` would not read. */
  star?: boolean;
}

function plan(value: string, start: number, end: number, tool: ComposerInlineToolId, options: PlanOptions = {}): FormatPlan {
  const map = formatMap(value);
  const style = TOOL_STYLE[tool];
  const { spans } = map;
  let pieces: SourceRange[];
  const caret = start === end;
  if (caret) {
    const pair = emptyPair(value, start, tool);
    if (pair) return { kind: "pair", edits: [{ from: pair.from, to: pair.to, insert: "" }], caret: pair.from };
    const ofStyle = spans.filter((span) => span.style === style);
    // At the end of the span's text: out past its closing mark (Docs, Slack), the text as it is.
    const ending = ofStyle.find((span) => span.close.from === start);
    if (ending) return { kind: "move", caret: ending.to, inside: true };
    // At the start of its text: out before its opening mark, so two presses swing out and in, never strip.
    const starting = ofStyle.find((span) => span.open.to === start);
    if (starting) return { kind: "move", caret: starting.from, inside: true };
    // Just outside a span: into it, at that end of its text.
    const after = ofStyle.find((span) => span.to === start);
    if (after) return { kind: "move", caret: after.close.from, inside: false };
    const before = ofStyle.find((span) => span.from === start);
    if (before) return { kind: "move", caret: before.open.to, inside: false };
    const atom = atomAround(map, style, start);
    if (!atom) {
      const around = innermostAround(spans, style, start);
      if (!around) return { kind: "insert" };
      const removed = [{ from: around.open.to, to: around.close.from }];
      return { kind: "remove", edits: removeEdits(value, around, removed), selection: { from: start, to: start }, caret: true, removed, kept: [] };
    }
    pieces = [atom];
  } else {
    pieces = selectionPieces(value, start, end, map);
    // Only spaces, between two spans of the format: they join (`**a** **b**` → `**a b**`).
    const joins = !value.slice(start, end).includes("\n") && spans.some((span) => span.style === style && span.to === start) && spans.some((span) => span.style === style && span.from === end);
    if (pieces.length === 0 && joins) pieces = [{ from: start, to: end }];
    if (pieces.length === 0) return { kind: "nothing" };
  }
  pieces = mergeRanges(pieces.map((piece) => widen(piece, map, style)));
  const caretAt = caret ? { from: start, to: start } : null;
  // A piece that is exactly another format's span is looked at for this one inside its marks (`***x***`, bold).
  const core = (piece: SourceRange) => {
    let range = piece;
    for (let span = spans.find((s) => s.style !== style && s.from === range.from && s.to === range.to); span; span = spans.find((s) => s.style !== style && s.from === range.from && s.to === range.to)) {
      range = { from: span.open.to, to: span.close.from };
    }
    return range;
  };
  const owners = pieces.map((piece) => outermost(spans, style, piece) ?? outermost(spans, style, core(piece)));
  if (owners.every(Boolean)) {
    pieces = pieces.map((piece, index) => (contains(owners[index]!, piece) ? piece : core(piece)));
    const edits: TextEdit[] = [];
    const removed: SourceRange[] = [];
    const kept: SourceRange[] = [];
    for (const span of new Set(owners as FormatSpan[])) {
      const inner = { from: span.open.to, to: span.close.from };
      const own = options.whole ? [inner] : mergeRanges(pieces
        .filter((piece, index) => owners[index] === span)
        .map((piece) => widen({ from: Math.max(piece.from, inner.from), to: Math.min(piece.to, inner.to) }, map, style, span)));
      removed.push(...own);
      edits.push(...removeEdits(value, span, own, kept));
    }
    const selection = caretAt ?? { from: pieces[0]!.from, to: pieces.at(-1)!.to };
    return { kind: "remove", edits, selection, caret, removed, kept };
  }
  // A span of the format that touches a piece joins it (`foo` + `**bar**` → `**foobar**`, never `**foo****bar**`).
  const targets = mergeRanges(pieces.filter((piece, index) => !owners[index]).map((piece) => {
    let { from, to } = piece;
    for (let changed = true; changed;) {
      changed = false;
      for (const span of spans) {
        if (span.style !== style || (span.to !== from && span.from !== to)) continue;
        from = Math.min(from, span.from);
        to = Math.max(to, span.to);
        changed = true;
      }
    }
    return { from, to };
  }));
  const edits: TextEdit[] = [];
  for (const target of targets) {
    const absorbed = spans.filter((span) => span.style === style && contains(target, span));
    let open: string = COMPOSER_INLINE_TOOLS[tool].before;
    let close: string = COMPOSER_INLINE_TOOLS[tool].after;
    const firstLink = absorbed[0];
    if (style === "link" && firstLink) close = value.slice(firstLink.close.from, firstLink.close.to);
    for (const span of absorbed) {
      edits.push({ from: span.open.from, to: span.open.to, insert: "" }, { from: span.close.from, to: span.close.to, insert: "" });
    }
    [open, close] = options.star && style === "emphasis" ? ["*", "*"] : marksFor(value, target.from, target.to, open, close);
    edits.push({ from: target.from, to: target.from, insert: open }, { from: target.to, to: target.to, insert: close });
  }
  const selection = caretAt ?? { from: Math.min(pieces[0]!.from, targets[0]!.from), to: Math.max(pieces.at(-1)!.to, targets.at(-1)!.to) };
  return { kind: "apply", edits, selection, caret, targets };
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const stopsWord = (char: string | undefined) => char === undefined || /\s/.test(char) || CJK.test(char);

/**
 * Whether, after `edit`, the renderer reads each of `formatted` as the text of a span of `style`, and none of
 * `plain` inside one.
 */
function rendersAs(value: string, edits: TextEdit[], edit: ComposerMarkdownEdit, style: InlineStyle, formatted: readonly SourceRange[], plain: readonly SourceRange[] = []): boolean {
  const next = value.slice(0, edit.start) + edit.text + value.slice(edit.end);
  const sorted = sortEdits(edits);
  const spans = formatMap(next).spans.filter((span) => span.style === style);
  const mapped = (range: SourceRange) => ({ from: mapPos(sorted, range.from, 1), to: mapPos(sorted, range.to, -1) });
  return formatted.every((range) => {
    const { from, to } = mapped(range);
    return spans.some((span) => span.open.to === from && span.close.from === to);
  }) && plain.every((range) => {
    const { from, to } = mapped(range);
    return !spans.some((span) => span.from < to && from < span.to);
  });
}

function planEdit(value: string, start: number, end: number, tool: ComposerInlineToolId, options: PlanOptions = {}): { edit: ComposerMarkdownEdit | null; renders: boolean } {
  const result = plan(value, start, end, tool, options);
  switch (result.kind) {
    case "pair":
      return { edit: toMarkdownEdit(value, result.edits, { from: result.caret, to: result.caret }, true), renders: true };
    case "move":
      return { edit: { start: result.caret, end: result.caret, text: "", selectionStart: result.caret, selectionEnd: result.caret }, renders: true };
    case "remove": {
      const edit = toMarkdownEdit(value, result.edits, result.selection, result.caret);
      return { edit, renders: !edit || rendersAs(value, result.edits, edit, TOOL_STYLE[tool], result.kept, result.removed) };
    }
    case "apply": {
      const edit = toMarkdownEdit(value, result.edits, result.selection, result.caret);
      return { edit, renders: !edit || rendersAs(value, result.edits, edit, TOOL_STYLE[tool], result.targets) };
    }
    case "insert": {
      const { before, after } = COMPOSER_INLINE_TOOLS[tool];
      const [open, close] = marksFor(value, start, start, before, after);
      return { edit: { start, end, text: open + close, selectionStart: start + open.length, selectionEnd: start + open.length }, renders: true };
    }
    case "nothing":
      return { edit: null, renders: true };
  }
}

/**
 * What toggling `tool` does to `value` with the selection `start`..`end`
 * (the rules at the top of this file); null when it changes nothing. An edit
 * with no text (`start` = `end`, `text` "") only moves the caret.
 *
 * Each edit is checked against the renderer. Putting a format on: where the
 * marks would not read as the format (`foo(bar)baz` → `foo*(bar)*baz`),
 * italic tries `*` for `_`, then the selection grows to the whole word (out to
 * a space or a CJK character) and tries once more; else nothing changes.
 * Taking it off part of a span: where the selection would still read as the
 * format or the rest would not (`**foo-bar-baz**`, `bar`: `**foo-**` is not
 * bold), the format comes off the whole span instead.
 */
export function composerFormatToggleEdit(value: string, start: number, end: number, tool: ComposerInlineToolId): ComposerMarkdownEdit | null {
  const first = planEdit(value, start, end, tool);
  if (first.renders) return first.edit;
  const kind = plan(value, start, end, tool).kind;
  if (kind === "remove") {
    const whole = planEdit(value, start, end, tool, { whole: true });
    return whole.renders ? whole.edit : null;
  }
  if (tool === "italic") {
    const star = planEdit(value, start, end, tool, { star: true });
    if (star.renders) return star.edit;
  }
  let from = start;
  let to = end;
  while (!stopsWord(value[from - 1])) from -= 1;
  while (!stopsWord(value[to])) to += 1;
  if (from === start && to === end) return null;
  const second = planEdit(value, from, to, tool);
  return second.renders ? second.edit : null;
}

/** The inline tools the selection `start`..`end` of `value` is in: the format bar shows them pressed, and pressing one takes it off. */
export function composerActiveFormats(value: string, start: number, end: number): Set<ComposerInlineToolId> {
  return new Set(TOOL_IDS.filter((tool) => {
    const result = plan(value, start, end, tool);
    return result.kind === "pair" || result.kind === "remove" || (result.kind === "move" && result.inside);
  }));
}

/** Toggles `tool` in the field (see composerFormatToggleEdit), as one undo step of its own (`paste`) unless told otherwise. */
export function toggleComposerFormat(field: ComposerField, tool: ComposerInlineToolId, mode: Extract<ComposerEditMode, "typing" | "paste"> = "paste") {
  if (!field.isEditable()) return;
  const { start, end } = field.getSelection();
  const edit = composerFormatToggleEdit(field.getValue(), start, end, tool);
  if (!edit) return;
  if (edit.start === edit.end && !edit.text) return field.setSelection({ start: edit.selectionStart, end: edit.selectionEnd });
  field.replaceRange({ from: edit.start, to: edit.end, text: edit.text, selection: { start: edit.selectionStart, end: edit.selectionEnd }, mode });
}
