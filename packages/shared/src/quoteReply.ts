import { firstLinePreview } from "./oneLinePreview";

/**
 * Maximum number of same-conversation `> msg=<id>` quote blocks resolved per
 * message by the server and accepted by the Web multi-quote composer.
 * Excess quote blocks gracefully degrade to plain blockquotes on display
 * without blocking sends or causing unbounded SQL fan-out (#proj-chat:#37).
 */
export const MAX_INLINE_QUOTES_PER_MESSAGE = 10;

/**
 * Ephemeral viewer-scoped quote resolution attached by the server on read
 * (never persisted in DB, never expanded in agent CLI reads, never attached
 * to room-wide real-time WS broadcasts).
 */
export interface ResolvedInlineQuote {
  /** Canonical UUID of the quoted message (used for jumping). */
  messageId: string;
  /** 8-character short ID matching `> msg=<shortId>`. */
  shortId: string;
  /** Target author display info verified by the server for this reader. */
  author: {
    name: string;
    type: "user" | "agent" | "external_projection" | "system";
  };
  /** Target message ISO-8601 creation timestamp. */
  createdAt: string;
  /** True when quoting a specific passage rather than the whole message opening. */
  isPartial: boolean;
}

export type InlineQuoteStatus = "hidden" | "deleted" | "edited" | "unavailable";
export type InlineQuoteStatuses = Record<string, { index: number; msgId: string; status: InlineQuoteStatus }>;

export function projectInlineQuoteContent(
  content: string,
  excerpts: ReadonlyMap<number, string> = new Map(),
): string {
  if (!hasSameConversationQuoteRef(content)) return content;
  // Each line with its line break (`split(/(?<=\n)/)` without the lookbehind
  // Safari < 16.4 cannot parse).
  const lines = content.match(/[^\n]*\n|[^\n]+/g) ?? [""];
  parseMessageQuoteSegments(content, (block, firstLine, count) => {
    const ending = lines[firstLine + count - 1].match(/\r?\n$/)?.[0] ?? "";
    lines[firstLine] = formatPlainBlockquote(excerpts.get(block.blockIndex) ?? "(quoted message unavailable)")
      + "\n> msg=" + block.refId + ending;
    lines.fill("", firstLine + 1, firstLine + count);
  });
  return lines.join("");
}

/** Map keyed by stringified 0-based `blockIndex` among quote blocks in the message. */
export type ResolvedInlineQuotesMap = Record<string, ResolvedInlineQuote>;

export interface ParsedQuoteBlock {
  kind: "quote_block";
  /** 0-based index among same-conversation quote blocks in this message. */
  blockIndex: number;
  /** Excerpt lines (without leading `> ` markers and without the trailing `msg=<id>` line). */
  excerpt: string;
  /** Lowercased 8-char hex short ID or full UUID from the trailing `msg=<id>` line. */
  refId: string;
  /** Original raw Markdown lines of the blockquote. */
  rawMarkdown: string;
}

export type ParsedMessageQuoteSegment =
  | { kind: "text"; text: string }
  | ParsedQuoteBlock;

const SAME_CONV_QUOTE_REF_RE =
  /^msg=([0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const BLOCKQUOTE_LINE_RE = /^\s{0,3}> ?(.*)$/;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})/;

/**
 * Fast O(1) pre-check so normal messages without `msg=` skip line scanning entirely.
 */
export function hasSameConversationQuoteRef(content: string): boolean {
  if (!content || !content.includes("msg=") || !content.includes(">")) return false;
  return /(?:^|\n)\s{0,3}>\s*msg=[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\s*(?:\r?\n|$)/i.test(
    content,
  );
}

/**
 * Parse a message's Markdown content into interleaved `text` and same-conversation
 * `quote_block` segments (`> <excerpt>\n> msg=<8-char-id>`), skipping fenced code
 * blocks so code examples containing `> msg=...` are never misparsed.
 */
export function parseMessageQuoteSegments(content: string, onBlock?: (block: ParsedQuoteBlock, firstLine: number, count: number) => void): ParsedMessageQuoteSegment[] {
  if (!hasSameConversationQuoteRef(content)) {
    return content ? [{ kind: "text", text: content }] : [];
  }

  const lines = content.split(/\r?\n/);
  const segments: ParsedMessageQuoteSegment[] = [];
  let textLines: string[] = [];
  let quoteRawLines: string[] = [];
  let quoteInnerLines: string[] = [];
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  let quoteStart = 0;
  let nextBlockIndex = 0;

  const flushText = () => {
    if (textLines.length === 0) return;
    const joined = textLines.join("\n");
    if (joined.trim().length > 0) {
      segments.push({ kind: "text", text: joined.replace(/^\n+|\n+$/g, "") });
    }
    textLines = [];
  };

  const flushQuote = () => {
    if (quoteRawLines.length === 0) return;

    // Trim trailing blank quoted lines (e.g. a bare `>`) before inspecting the last line.
    let lastNonEmpty = quoteInnerLines.length - 1;
    while (lastNonEmpty >= 0 && quoteInnerLines[lastNonEmpty].trim().length === 0) {
      lastNonEmpty -= 1;
    }

    const lastLine = lastNonEmpty >= 0 ? quoteInnerLines[lastNonEmpty].trim() : "";
    const match = SAME_CONV_QUOTE_REF_RE.exec(lastLine);
    if (match && lastNonEmpty > 0) {
      // Trim leading/trailing empty lines from the excerpt itself.
      let excerptEnd = lastNonEmpty - 1;
      while (excerptEnd >= 0 && quoteInnerLines[excerptEnd].trim().length === 0) {
        excerptEnd -= 1;
      }
      let excerptStart = 0;
      while (excerptStart <= excerptEnd && quoteInnerLines[excerptStart].trim().length === 0) {
        excerptStart += 1;
      }
      if (excerptStart <= excerptEnd) {
        const excerpt = quoteInnerLines.slice(excerptStart, excerptEnd + 1).join("\n");
        flushText();
        const block: ParsedQuoteBlock = {
          kind: "quote_block",
          blockIndex: nextBlockIndex++,
          excerpt,
          refId: match[1].toLowerCase(),
          rawMarkdown: quoteRawLines.join("\n"),
        };
        segments.push(block);
        onBlock?.(block, quoteStart, quoteRawLines.length);
        quoteRawLines = [];
        quoteInnerLines = [];
        return;
      }
    }

    // Not a same-conversation quote block: keep verbatim inside surrounding text.
    textLines.push(...quoteRawLines);
    quoteRawLines = [];
    quoteInnerLines = [];
  };

  for (const [lineIndex, line] of lines.entries()) {
    if (activeFenceChar !== null) {
      textLines.push(line);
      const closeRe = new RegExp(`^\\s{0,3}${activeFenceChar}{${activeFenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }

    const bqMatch = BLOCKQUOTE_LINE_RE.exec(line);
    if (bqMatch) {
      if (!quoteRawLines.length) quoteStart = lineIndex;
      quoteRawLines.push(line);
      quoteInnerLines.push(bqMatch[1]);
      continue;
    }

    flushQuote();

    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen) {
      const marker = fenceOpen[1];
      const ch = marker[0] as "`" | "~";
      // Backtick info strings cannot contain backticks (CommonMark spec).
      if (ch === "~" || !line.slice(fenceOpen.index + fenceOpen[0].length).includes("`")) {
        activeFenceChar = ch;
        activeFenceLen = marker.length;
      }
    }

    textLines.push(line);
  }

  flushQuote();
  flushText();
  return segments;
}

/** Extract all same-conversation quote blocks (`> ...\n> msg=<id>`) in message order. */
export function extractSameConversationQuoteBlocks(content: string): ParsedQuoteBlock[] {
  if (!hasSameConversationQuoteRef(content)) return [];
  const out: ParsedQuoteBlock[] = [];
  for (const seg of parseMessageQuoteSegments(content)) {
    if (seg.kind === "quote_block") out.push(seg);
  }
  return out;
}

/**
 * Render an excerpt as a plain Markdown blockquote (without the trailing `msg=<id>` line).
 * Used on the Web display layer when a same-conversation quote block degrades so
 * humans see a clean blockquote while `messages.content` and agent reads stay verbatim.
 */
export function formatPlainBlockquote(excerpt: string): string {
  return excerpt
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

/**
 * Strip leading same-conversation quote blocks from a message when deriving a
 * whole-message quote excerpt so quoting a reply quotes its own words, not its ancestor.
 */
export function stripLeadingQuoteReplyBlocks(content: string): string {
  if (!hasSameConversationQuoteRef(content)) return content;
  const segments = parseMessageQuoteSegments(content);
  let start = 0;
  while (start < segments.length && segments[start].kind === "quote_block") {
    start += 1;
  }
  if (start === 0) return content;
  const rest = segments
    .slice(start)
    .map((seg) => (seg.kind === "text" ? seg.text : seg.rawMarkdown))
    .join("\n\n")
    .trim();
  return rest;
}

/**
 * Single-line preview truncation delegated to `agentInboxPreview` (first
 * non-blank line, folded to one line, max 120 chars, surrogate-safe).
 * Appends `…` when truncated.
 */
export function buildWholeMessageQuoteExcerpt(content: string): { excerpt: string; truncated: boolean } {
  const source = stripLeadingQuoteReplyBlocks(content).trim() || content.trim();
  const { preview, previewTruncated } = firstLinePreview(source);
  if (!preview) return { excerpt: "", truncated: false };
  return {
    excerpt: previewTruncated ? `${preview.trimEnd()}…` : preview,
    truncated: previewTruncated,
  };
}

/**
 * Serialize a Web composer Quote Reply into the unified read/write Markdown format:
 *   > <excerpt>
 *   > msg=<8-char-shortId>
 *
 *   <replyBody>
 */
export function serializeInlineQuoteReply(
  excerpt: string,
  targetMessageId: string,
  replyBody: string,
): string {
  const shortId = targetMessageId.trim().slice(0, 8).toLowerCase();
  const cleanExcerpt = excerpt.replace(/\r\n?/g, "\n");
  const quoteLines = cleanExcerpt
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
  const body = replyBody.trim();
  return body ? `${quoteLines}\n> msg=${shortId}\n\n${body}` : `${quoteLines}\n> msg=${shortId}`;
}

export type InlineQuoteComposeSegment =
  | { kind: "text"; text: string }
  | { kind: "quote"; excerpt: string; targetMessageId: string };

/**
 * Serialize an ordered sequence of interleaved text and same-conversation quote
 * blocks into the canonical Markdown wire format (`> <excerpt>\n> msg=<shortId>`
 * separated by blank lines), isomorphic with Agent CLI messages.
 */
export function serializeInlineQuoteBlocks(
  segments: readonly InlineQuoteComposeSegment[],
): string {
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.kind === "quote") {
      const serialized = serializeInlineQuoteReply(seg.excerpt, seg.targetMessageId, "");
      if (serialized) parts.push(serialized);
    } else {
      const trimmed = seg.text.trim();
      if (trimmed.length > 0) parts.push(trimmed);
    }
  }
  return parts.join("\n\n");
}

const TRUNCATED_QUOTE_REF_LINE_RE =
  /^msg=(?:[0-9a-f]{0,8}|[0-9a-f]{8}-[0-9a-f-]{0,28})…$/i;

// Single-line collapsed same-conversation quote ref (`> excerpt > msg=<id>` or truncated `> msg=<prefix>…`).
const COLLAPSED_QUOTE_REF_TOKEN_RE =
  /\s+>\s*msg=(?:[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|(?:[0-9a-f]{0,8}|[0-9a-f]{8}-[0-9a-f-]{0,28})…)(?=\s|$)/gi;

function stripTrailingTruncatedQuoteBlock(content: string, mode: "extract" | "strip-ref"): string {
  if (!content.includes("…") || !content.includes("msg=") || !content.includes(">")) {
    return content;
  }

  const lines = content.split(/\r?\n/);
  let lastNonEmpty = lines.length - 1;
  while (lastNonEmpty >= 0 && lines[lastNonEmpty]!.trim().length === 0) {
    lastNonEmpty -= 1;
  }
  if (lastNonEmpty < 1) return content;

  const lastBqMatch = BLOCKQUOTE_LINE_RE.exec(lines[lastNonEmpty]!);
  if (!lastBqMatch || !TRUNCATED_QUOTE_REF_LINE_RE.test(lastBqMatch[1]!.trim())) {
    return content;
  }

  // Verify the trailing line is not inside an open fenced code block.
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  for (let i = 0; i <= lastNonEmpty; i += 1) {
    const line = lines[i]!;
    if (activeFenceChar !== null) {
      const closeRe = new RegExp(`^\\s{0,3}${activeFenceChar}{${activeFenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }
    if (BLOCKQUOTE_LINE_RE.test(line)) continue;
    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen) {
      const marker = fenceOpen[1]!;
      const ch = marker[0] as "`" | "~";
      if (ch === "~" || !line.slice(fenceOpen.index + fenceOpen[0].length).includes("`")) {
        activeFenceChar = ch;
        activeFenceLen = marker.length;
      }
    }
  }
  if (activeFenceChar !== null) return content;

  let runStart = lastNonEmpty - 1;
  while (runStart >= 0 && BLOCKQUOTE_LINE_RE.test(lines[runStart]!)) {
    runStart -= 1;
  }
  runStart += 1;

  const excerptLines: string[] = [];
  for (let i = runStart; i < lastNonEmpty; i += 1) {
    const match = BLOCKQUOTE_LINE_RE.exec(lines[i]!);
    if (match) excerptLines.push(match[1]!);
  }
  while (excerptLines.length > 0 && excerptLines[0]!.trim().length === 0) excerptLines.shift();
  while (excerptLines.length > 0 && excerptLines[excerptLines.length - 1]!.trim().length === 0) excerptLines.pop();
  if (excerptLines.length === 0) return content;

  const before = lines.slice(0, runStart).join("\n").trim();
  const excerptRaw = excerptLines.join("\n");
  const excerptWithEllipsis = excerptRaw.endsWith("…") ? excerptRaw : `${excerptRaw.trimEnd()}…`;

  if (mode === "extract") {
    return before.length > 0 ? before : excerptWithEllipsis;
  }
  const plainQuote = formatPlainBlockquote(excerptWithEllipsis);
  return before.length > 0 ? `${before}\n\n${plainQuote}` : plainQuote;
}

function stripInlineCollapsedQuoteRefs(text: string): string {
  COLLAPSED_QUOTE_REF_TOKEN_RE.lastIndex = 0;
  let result = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = COLLAPSED_QUOTE_REF_TOKEN_RE.exec(text)) !== null) {
    const token = match[0];
    const before = text.slice(lastIndex, match.index);
    result += token.endsWith("…") ? `${before.trimEnd()}…` : before;
    lastIndex = match.index + token.length;
  }
  if (lastIndex === 0) return text;
  result += text.slice(lastIndex);
  return result.replace(/\s+/g, " ").trim();
}

function cleanCollapsedSingleLineQuoteRefs(content: string, mode: "extract" | "strip-ref"): string {
  if (mode === "strip-ref") {
    return stripInlineCollapsedQuoteRefs(content);
  }

  if (!/^\s*>/.test(content)) {
    return stripInlineCollapsedQuoteRefs(content);
  }

  let cursor = 0;
  const excerpts: string[] = [];
  let lastEndedWithEllipsis = false;

  while (cursor < content.length) {
    const slice = content.slice(cursor);
    const lead = /^\s*>\s*/.exec(slice);
    if (!lead) break;
    const afterLead = cursor + lead[0].length;
    COLLAPSED_QUOTE_REF_TOKEN_RE.lastIndex = afterLead;
    const refMatch = COLLAPSED_QUOTE_REF_TOKEN_RE.exec(content);
    if (!refMatch) break;
    const excerpt = content.slice(afterLead, refMatch.index).replace(/\s+>\s+/g, " ").trim();
    if (!excerpt) break;
    excerpts.push(excerpt);
    lastEndedWithEllipsis = refMatch[0].endsWith("…");
    cursor = refMatch.index + refMatch[0].length;
  }

  if (excerpts.length === 0) {
    return stripInlineCollapsedQuoteRefs(content);
  }

  const rest = stripInlineCollapsedQuoteRefs(content.slice(cursor).trim());
  if (rest.length > 0) return rest;

  const fallback = excerpts.join(" ");
  return lastEndedWithEllipsis && !fallback.endsWith("…") ? `${fallback.trimEnd()}…` : fallback;
}

/**
 * Strip trailing `> msg=<id>` ref lines while keeping quoted excerpts as plain
 * Markdown blockquotes. Used on multi-line/context-preserving human surfaces
 * (e.g. forwarded bundles, touch select-text drawer, search snippet fallback)
 * so humans never see raw `> msg=<id>` metadata while agent reads stay verbatim.
 */
export function stripQuoteReplyRefsForPreview(content: string): string {
  if (!content || !content.includes("msg=") || !content.includes(">")) return content;

  if (hasSameConversationQuoteRef(content)) {
    const segments = parseMessageQuoteSegments(content);
    const parts: string[] = [];
    let hasQuoteBlock = false;
    for (const seg of segments) {
      if (seg.kind === "quote_block") {
        hasQuoteBlock = true;
        parts.push(formatPlainBlockquote(seg.excerpt));
      } else {
        const cleaned = stripTrailingTruncatedQuoteBlock(seg.text, "strip-ref");
        if (cleaned.trim().length > 0) parts.push(cleaned);
      }
    }
    if (!hasQuoteBlock) {
      return stripTrailingTruncatedQuoteBlock(content, "strip-ref");
    }
    return parts.join("\n\n");
  }

  if (content.includes("\n") || content.includes("\r")) {
    return stripTrailingTruncatedQuoteBlock(content, "strip-ref");
  }

  return cleanCollapsedSingleLineQuoteRefs(content, "strip-ref");
}

/**
 * Extract clean preview text from a message that may contain same-conversation
 * Quote Reply blocks (`> <excerpt>\n> msg=<id>`):
 * - When the author wrote reply text, returns their own text (dropping quoted
 *   ancestor blocks) so compact surfaces (inline thread replies, Activity,
 *   notifications, outline, drafts, saved, task source, DM list) lead with
 *   what this sender actually said instead of repeating the quoted message or
 *   leaking raw `> msg=<id>` refs.
 * - When the message consists solely of quote block(s), falls back to the clean
 *   quoted excerpt(s) without `> ` or `> msg=<id>`.
 * - Also handles legacy/truncated single-line collapsed previews safely and
 *   leaves plain blockquotes (without `> msg=<id>`) and code blocks untouched.
 */
export function extractQuoteReplyPreviewText(content: string): string {
  if (!content || !content.includes("msg=") || !content.includes(">")) return content;

  if (hasSameConversationQuoteRef(content)) {
    const segments = parseMessageQuoteSegments(content);
    const quoteBlocks: ParsedQuoteBlock[] = [];
    const textParts: string[] = [];
    for (const seg of segments) {
      if (seg.kind === "quote_block") {
        quoteBlocks.push(seg);
      } else {
        const cleaned = stripTrailingTruncatedQuoteBlock(seg.text, "extract").trim();
        if (cleaned.length > 0) textParts.push(cleaned);
      }
    }
    if (quoteBlocks.length === 0) {
      return stripTrailingTruncatedQuoteBlock(content, "extract");
    }
    if (textParts.length > 0) {
      return textParts.join("\n\n");
    }
    const excerpts = quoteBlocks.map((b) => b.excerpt.trim()).filter(Boolean);
    return excerpts.length > 0 ? excerpts.join("\n\n") : content;
  }

  if (content.includes("\n") || content.includes("\r")) {
    return stripTrailingTruncatedQuoteBlock(content, "extract");
  }

  return cleanCollapsedSingleLineQuoteRefs(content, "extract");
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function stripLightMarkdown(text: string): string {
  return text
    // Inline links [label](url) -> label
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // Fenced/inline code markers, bold/italic/strike markers, heading/list/blockquote prefixes
    .replace(/(^|\n)\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/g, "$1")
    .replace(/[`*_~]/g, "");
}

/**
 * Anti-spoofing excerpt check used by the server before attaching a target author
 * name and jump link. Normalizes whitespace and light Markdown so text selected
 * from rendered HTML matches the stored Markdown source, while forged/paraphrased
 * quotes fail verification and degrade cleanly to plain blockquotes.
 */
export function verifyQuoteExcerptInContent(
  excerpt: string,
  targetContent: string,
): { verified: boolean; isPartial: boolean } {
  const trimmedExcerpt = excerpt.trim();
  const trimmedTarget = targetContent.trim();
  if (!trimmedExcerpt || !trimmedTarget) {
    return { verified: false, isPartial: false };
  }

  // Whole-message quotes may carry a trailing `…` (or `...`) from 120-char truncation.
  const withoutEllipsis = trimmedExcerpt.endsWith("…")
    ? trimmedExcerpt.slice(0, -1).trim()
    : trimmedExcerpt.endsWith("...")
      ? trimmedExcerpt.slice(0, -3).trim()
      : trimmedExcerpt;
  if (!withoutEllipsis) {
    return { verified: false, isPartial: false };
  }

  const rawNormTarget = normalizeWhitespace(trimmedTarget);
  const rawNormExcerpt = normalizeWhitespace(withoutEllipsis);
  const strippedNormTarget = normalizeWhitespace(stripLightMarkdown(trimmedTarget));
  const strippedNormExcerpt = normalizeWhitespace(stripLightMarkdown(withoutEllipsis));

  const matched =
    (rawNormExcerpt.length > 0 && rawNormTarget.includes(rawNormExcerpt)) ||
    (strippedNormExcerpt.length > 0 && strippedNormTarget.includes(strippedNormExcerpt));

  if (!matched) {
    return { verified: false, isPartial: false };
  }

  const bodyOnly = stripLeadingQuoteReplyBlocks(trimmedTarget).trim() || trimmedTarget;
  const wholePreview = buildWholeMessageQuoteExcerpt(trimmedTarget).excerpt.replace(/…$/, "").trim();
  const normBodyRaw = normalizeWhitespace(bodyOnly);
  const normBodyStripped = normalizeWhitespace(stripLightMarkdown(bodyOnly));
  const normWholeRaw = normalizeWhitespace(wholePreview);
  const normWholeStripped = normalizeWhitespace(stripLightMarkdown(wholePreview));

  const isWhole =
    rawNormExcerpt === rawNormTarget ||
    strippedNormExcerpt === strippedNormTarget ||
    rawNormExcerpt === normBodyRaw ||
    strippedNormExcerpt === normBodyStripped ||
    (normWholeRaw.length > 0 && rawNormExcerpt === normWholeRaw) ||
    (normWholeStripped.length > 0 && strippedNormExcerpt === normWholeStripped);

  return { verified: true, isPartial: !isWhole };
}
