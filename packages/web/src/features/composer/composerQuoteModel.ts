import {
  hasSameConversationQuoteRef,
  MAX_INLINE_QUOTES_PER_MESSAGE,
  parseMessageQuoteSegments,
  serializeInlineQuoteBlocks,
} from "@botiverse/raft-shared";
import type { ResolvedInlineQuotesMap } from "@botiverse/raft-shared";
import type { PendingComposerQuote } from "./composerQuoteStore";

export type ComposerTextBlock = {
  id: string;
  kind: "text";
  text: string;
  /** True when the user explicitly opened an empty text gap above/between quotes. */
  explicitGap?: boolean;
};

export type ComposerQuoteBlock = {
  id: string;
  kind: "quote";
  quote: PendingComposerQuote;
};

export type ComposerBlock = ComposerTextBlock | ComposerQuoteBlock;

export interface ComposerBlockCursor {
  blockId?: string | null;
  offset?: number;
}

export type InsertQuoteResult =
  | {
      status: "inserted";
      blocks: ComposerBlock[];
      quoteBlockId: string;
      focusBlockId: string;
      focusOffset: number;
    }
  | {
      status: "duplicate";
      blocks: ComposerBlock[];
      duplicateBlockId: string;
    }
  | {
      status: "limit";
      blocks: ComposerBlock[];
    };

let nextBlockSeq = 1;
export function createComposerBlockId(prefix: "t" | "q"): string {
  nextBlockSeq += 1;
  return `${prefix}-${nextBlockSeq}`;
}

export function normalizeExcerptKey(excerpt: string): string {
  return excerpt.replace(/\s+/g, " ").trim().toLowerCase();
}

export function countComposerQuotes(blocks: readonly ComposerBlock[]): number {
  let count = 0;
  for (const b of blocks) {
    if (b.kind === "quote") count += 1;
  }
  return count;
}

export function hasComposerReplyText(blocks: readonly ComposerBlock[]): boolean {
  for (const b of blocks) {
    if (b.kind === "text" && b.text.trim().length > 0) return true;
  }
  return false;
}

export function extractComposerReplyText(blocks: readonly ComposerBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.kind === "text" && b.text.trim().length > 0) parts.push(b.text.trim());
  }
  return parts.join("\n\n");
}

/**
 * Enforce the 3 Scheme B structural invariants:
 *  1. Merge adjacent `text` blocks losslessly (joining non-empty texts with `\n`).
 *  2. Drop unrequested empty `text` blocks directly before a `quote` block so
 *     back-to-back quotes stack cleanly (keeping `explicitGap: true` gaps).
 *  3. Always end with a trailing `text` block as a focusable default reply slot.
 */
export function normalizeComposerBlocks(input: readonly ComposerBlock[]): ComposerBlock[] {
  const merged: ComposerBlock[] = [];
  for (const block of input) {
    if (block.kind === "quote") {
      merged.push(block);
      continue;
    }
    const cleaned: ComposerTextBlock = block.text.length > 0
      ? { id: block.id, kind: "text", text: block.text }
      : { id: block.id, kind: "text", text: "", ...(block.explicitGap ? { explicitGap: true } : {}) };
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === "text") {
      const joined = prev.text.length > 0 && cleaned.text.length > 0
        ? `${prev.text}\n${cleaned.text}`
        : `${prev.text}${cleaned.text}`;
      const keepGap = joined.length === 0 && Boolean(prev.explicitGap || cleaned.explicitGap);
      merged[merged.length - 1] = {
        id: prev.id,
        kind: "text",
        text: joined,
        ...(keepGap ? { explicitGap: true } : {}),
      };
    } else {
      merged.push(cleaned);
    }
  }

  const pruned: ComposerBlock[] = [];
  for (let i = 0; i < merged.length; i += 1) {
    const block = merged[i]!;
    const next = merged[i + 1];
    if (
      block.kind === "text"
      && block.text.length === 0
      && !block.explicitGap
      && next?.kind === "quote"
    ) {
      continue;
    }
    pruned.push(block);
  }

  if (pruned.length === 0 || pruned[pruned.length - 1]!.kind !== "text") {
    pruned.push({ id: createComposerBlockId("t"), kind: "text", text: "" });
  }
  return pruned;
}

export function createTextOnlyBlocks(text: string): ComposerBlock[] {
  return [{ id: createComposerBlockId("t"), kind: "text", text }];
}

/**
 * Insert a quote block at the active text cursor (default "quote-first, reply-below"):
 * - Never dedupes by `messageId` alone; only guards exact `(messageId, normalizedExcerpt)`.
 * - Enforces `MAX_INLINE_QUOTES_PER_MESSAGE` (10).
 * - Splits the target text block at `cursor.offset`, places the new quote card there,
 *   and returns focus coordinates for the text block directly below the quote card.
 */
export function insertQuoteAtCursor(
  blocks: readonly ComposerBlock[],
  quote: PendingComposerQuote,
  cursor?: ComposerBlockCursor,
): InsertQuoteResult {
  const normKey = normalizeExcerptKey(quote.excerpt);
  const existingDup = blocks.find(
    (b): b is ComposerQuoteBlock =>
      b.kind === "quote"
      && b.quote.messageId.slice(0, 8).toLowerCase() === quote.messageId.slice(0, 8).toLowerCase()
      && normalizeExcerptKey(b.quote.excerpt) === normKey,
  );
  if (existingDup) {
    return { status: "duplicate", blocks: [...blocks], duplicateBlockId: existingDup.id };
  }

  if (countComposerQuotes(blocks) >= MAX_INLINE_QUOTES_PER_MESSAGE) {
    return { status: "limit", blocks: [...blocks] };
  }

  const normalized = normalizeComposerBlocks(blocks);
  let targetIdx = cursor?.blockId
    ? normalized.findIndex((b) => b.kind === "text" && b.id === cursor.blockId)
    : -1;
  if (targetIdx < 0) {
    for (let i = normalized.length - 1; i >= 0; i -= 1) {
      if (normalized[i]!.kind === "text") {
        targetIdx = i;
        break;
      }
    }
  }
  const target = normalized[targetIdx] as ComposerTextBlock;
  const rawOffset = typeof cursor?.offset === "number" ? cursor.offset : target.text.length;
  const offset = Math.max(0, Math.min(rawOffset, target.text.length));
  const before = target.text.slice(0, offset).replace(/[ \t]+$/, "");
  const after = target.text.slice(offset).replace(/^\n+/, "");

  const quoteBlock: ComposerQuoteBlock = { id: createComposerBlockId("q"), kind: "quote", quote };
  const keepAfterExplicitGap = after.length === 0 && normalized[targetIdx + 1]?.kind === "quote";
  const afterBlock: ComposerTextBlock = {
    id: createComposerBlockId("t"),
    kind: "text",
    text: after,
    ...(keepAfterExplicitGap ? { explicitGap: true } : {}),
  };
  const replacement: ComposerBlock[] = before.length > 0
    ? [{ id: target.id, kind: "text", text: before }, quoteBlock, afterBlock]
    : [quoteBlock, afterBlock];

  const next = normalizeComposerBlocks([
    ...normalized.slice(0, targetIdx),
    ...replacement,
    ...normalized.slice(targetIdx + 1),
  ]);

  // Locate the text block directly after our newly inserted quote block.
  const qIdx = next.findIndex((b) => b.id === quoteBlock.id);
  const afterInserted = next[qIdx + 1];
  const focusBlockId = afterInserted?.kind === "text"
    ? afterInserted.id
    : next[next.length - 1]!.id;

  return {
    status: "inserted",
    blocks: next,
    quoteBlockId: quoteBlock.id,
    focusBlockId,
    focusOffset: 0,
  };
}

/**
 * Open an explicit text block directly below `quoteBlockId` so the user can
 * interleave a reply between two stacked quotes. If a text block already
 * follows the quote, focuses that existing block instead of creating a duplicate.
 */
export function insertTextGapAfterQuote(
  blocks: readonly ComposerBlock[],
  quoteBlockId: string,
): { blocks: ComposerBlock[]; focusBlockId: string } {
  const normalized = normalizeComposerBlocks(blocks);
  const idx = normalized.findIndex((b) => b.kind === "quote" && b.id === quoteBlockId);
  if (idx < 0) {
    const last = normalized[normalized.length - 1]!;
    return { blocks: normalized, focusBlockId: last.id };
  }
  const next = normalized[idx + 1];
  if (next?.kind === "text") {
    return { blocks: normalized, focusBlockId: next.id };
  }
  const gap: ComposerTextBlock = {
    id: createComposerBlockId("t"),
    kind: "text",
    text: "",
    explicitGap: true,
  };
  const inserted = normalizeComposerBlocks([
    ...normalized.slice(0, idx + 1),
    gap,
    ...normalized.slice(idx + 1),
  ]);
  return { blocks: inserted, focusBlockId: gap.id };
}

/**
 * Remove an empty non-trailing text block (intro or interleaved gap) without
 * touching adjacent quote strips, moving focus to the nearest preceding text
 * block (at end) or else the nearest following text block (at offset 0).
 */
export function removeEmptyTextBlock(
  blocks: readonly ComposerBlock[],
  textBlockId: string,
): { blocks: ComposerBlock[]; focusBlockId: string; focusOffset: number } {
  const idx = blocks.findIndex((b) => b.kind === "text" && b.id === textBlockId);
  if (idx < 0 || idx === blocks.length - 1) {
    const normalized = normalizeComposerBlocks(blocks);
    const fallback = normalized[idx]?.kind === "text"
      ? normalized[idx]
      : normalized[normalized.length - 1]!;
    return {
      blocks: normalized,
      focusBlockId: fallback.id,
      focusOffset: fallback.kind === "text" ? fallback.text.length : 0,
    };
  }
  const target = blocks[idx];
  if (!target || target.kind !== "text" || target.text.length > 0) {
    return {
      blocks: [...blocks],
      focusBlockId: textBlockId,
      focusOffset: 0,
    };
  }

  const remaining = [...blocks.slice(0, idx), ...blocks.slice(idx + 1)];
  const normalized = normalizeComposerBlocks(remaining);

  for (let i = Math.min(idx - 1, normalized.length - 1); i >= 0; i -= 1) {
    const cand = normalized[i];
    if (cand?.kind === "text") {
      return { blocks: normalized, focusBlockId: cand.id, focusOffset: cand.text.length };
    }
  }
  for (let i = Math.max(0, idx); i < normalized.length; i += 1) {
    const cand = normalized[i];
    if (cand?.kind === "text") {
      return { blocks: normalized, focusBlockId: cand.id, focusOffset: 0 };
    }
  }
  const last = normalized[normalized.length - 1]!;
  return {
    blocks: normalized,
    focusBlockId: last.id,
    focusOffset: last.kind === "text" ? last.text.length : 0,
  };
}

/**
 * Open an explicit text block directly before `blocks[quoteIndex]` (used when
 * pressing ArrowUp above the first quote to add an intro line seamlessly).
 */
export function insertTextGapBeforeIndex(
  blocks: readonly ComposerBlock[],
  quoteIndex: number,
): { blocks: ComposerBlock[]; focusBlockId: string } {
  const normalized = normalizeComposerBlocks(blocks);
  if (quoteIndex < 0 || quoteIndex >= normalized.length) {
    const last = normalized[normalized.length - 1]!;
    return { blocks: normalized, focusBlockId: last.id };
  }
  const prev = normalized[quoteIndex - 1];
  if (prev?.kind === "text") {
    return { blocks: normalized, focusBlockId: prev.id };
  }
  const gap: ComposerTextBlock = {
    id: createComposerBlockId("t"),
    kind: "text",
    text: "",
    explicitGap: true,
  };
  const next = normalizeComposerBlocks([
    ...normalized.slice(0, quoteIndex),
    gap,
    ...normalized.slice(quoteIndex),
  ]);
  return { blocks: next, focusBlockId: gap.id };
}

/**
 * Update the text of one text block; clears `explicitGap` once non-empty.
 */
export function updateTextBlock(
  blocks: readonly ComposerBlock[],
  blockId: string,
  text: string,
): ComposerBlock[] {
  let changed = false;
  const next = blocks.map((b) => {
    if (b.kind !== "text" || b.id !== blockId) return b;
    changed = true;
    return text.length > 0
      ? { id: b.id, kind: "text" as const, text }
      : { id: b.id, kind: "text" as const, text: "", ...(b.explicitGap ? { explicitGap: true } : {}) };
  });
  return changed ? next : [...blocks];
}

/**
 * Drop an empty non-trailing text block before a quote on blur so untouched or
 * emptied gaps collapse cleanly back into stacked quote cards.
 */
export function collapseEmptyExplicitGap(
  blocks: readonly ComposerBlock[],
  blockId: string,
): ComposerBlock[] {
  const idx = blocks.findIndex((b) => b.kind === "text" && b.id === blockId);
  if (idx < 0 || idx === blocks.length - 1) return [...blocks];
  const target = blocks[idx];
  if (!target || target.kind !== "text" || target.text.length > 0) {
    return [...blocks];
  }
  return normalizeComposerBlocks(
    blocks.map((b) => (b.id === blockId ? { id: b.id, kind: "text" as const, text: "" } : b)),
  );
}

/**
 * Remove a quote block and losslessly merge surrounding text blocks, returning
 * the focus block and caret offset right at the merge seam.
 */
export function removeQuoteBlock(
  blocks: readonly ComposerBlock[],
  quoteBlockId: string,
): { blocks: ComposerBlock[]; focusBlockId: string; focusOffset: number } {
  const idx = blocks.findIndex((b) => b.kind === "quote" && b.id === quoteBlockId);
  if (idx < 0) {
    const last = blocks[blocks.length - 1];
    return {
      blocks: [...blocks],
      focusBlockId: last?.id ?? "",
      focusOffset: last?.kind === "text" ? last.text.length : 0,
    };
  }
  const prev = blocks[idx - 1];
  const next = blocks[idx + 1];
  const seamOffset = prev?.kind === "text" ? prev.text.length : 0;
  const preferredFocusId = prev?.kind === "text"
    ? prev.id
    : next?.kind === "text"
      ? next.id
      : undefined;

  const remaining = [...blocks.slice(0, idx), ...blocks.slice(idx + 1)];
  const normalized = normalizeComposerBlocks(remaining);
  const focusBlock = (preferredFocusId ? normalized.find((b) => b.id === preferredFocusId) : null)
    ?? normalized.find((b) => b.kind === "text")
    ?? normalized[normalized.length - 1]!;

  return {
    blocks: normalized,
    focusBlockId: focusBlock.id,
    focusOffset: Math.min(seamOffset, focusBlock.kind === "text" ? focusBlock.text.length : 0),
  };
}

/**
 * Serialize blocks to the unified Markdown wire/draft format (`> <excerpt>\n> msg=<shortId>`).
 */
export function serializeComposerBlocks(blocks: readonly ComposerBlock[]): string {
  return serializeInlineQuoteBlocks(
    blocks.map((b) =>
      b.kind === "quote"
        ? { kind: "quote" as const, excerpt: b.quote.excerpt, targetMessageId: b.quote.messageId }
        : { kind: "text" as const, text: b.text },
    ),
  );
}

/**
 * Hydrate a serialized Markdown draft back into structured blocks.
 * Fast-paths straight to a single text block when there are no `> msg=<id>` refs.
 */
export function parseDraftToComposerBlocks(
  draft: string,
  resolveQuoteMeta: (refId: string, excerpt: string) => PendingComposerQuote,
): ComposerBlock[] {
  if (!draft || !hasSameConversationQuoteRef(draft)) {
    return createTextOnlyBlocks(draft);
  }
  const segments = parseMessageQuoteSegments(draft);
  const blocks: ComposerBlock[] = [];
  for (const seg of segments) {
    if (seg.kind === "quote_block") {
      blocks.push({
        id: createComposerBlockId("q"),
        kind: "quote",
        quote: resolveQuoteMeta(seg.refId, seg.excerpt),
      });
    } else {
      blocks.push({
        id: createComposerBlockId("t"),
        kind: "text",
        text: seg.text,
      });
    }
  }
  return normalizeComposerBlocks(blocks);
}

/**
 * Build optimistic `resolvedQuotes` for EVERY quote block (`"0"` .. `"N-1"`,
 * capped at `MAX_INLINE_QUOTES_PER_MESSAGE`) so sender sees zero flicker.
 */
export function buildOptimisticResolvedQuotesFromBlocks(
  blocks: readonly ComposerBlock[],
): ResolvedInlineQuotesMap | undefined {
  const quotes = blocks.filter((b): b is ComposerQuoteBlock => b.kind === "quote");
  if (quotes.length === 0) return undefined;
  const map: ResolvedInlineQuotesMap = {};
  const limit = Math.min(quotes.length, MAX_INLINE_QUOTES_PER_MESSAGE);
  for (let i = 0; i < limit; i += 1) {
    const q = quotes[i]!.quote;
    map[String(i)] = {
      messageId: q.messageId,
      shortId: q.messageId.slice(0, 8).toLowerCase(),
      author: {
        name: q.authorName,
        type: q.authorType,
      },
      createdAt: q.createdAt,
      isPartial: q.isPartial,
    };
  }
  return map;
}
