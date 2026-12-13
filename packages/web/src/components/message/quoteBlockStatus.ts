// What became of each message a reply quotes (#proj-chat:#64; server slock
// #18101). This module is the field's one reader.
//
// A message read by this person (a list page, and `GET /messages/:id/
// resolved-quotes`, which also answers its `content` and `resolvedQuotes`)
// carries, viewer-scoped,
//
//   quoteStatuses: { "<index>": { index, msgId, status } }
//
// keyed by the same-conversation quote block's 0-based index (as
// `resolvedQuotes`), `msgId` being the short id or UUID as the block's
// `msg=` line writes it. A block with no entry renders as it does today
// (a whole-message quote of an edited message already reads its current
// words: the server writes them into `content`). Otherwise:
//
//   deleted      one muted line "This message was deleted": no author, time,
//                words or link. `hidden` (the reader deleted it for
//                themselves, proposed in #proj-chat:#65) looks the same.
//   unavailable  one muted line "You can't view this message": no author, time,
//                words or link.
//   edited       a passage quote whose words were edited out of the message:
//                "The quoted text was edited", with the jump to the message.
//
// An entry whose `msgId` isn't the block's `msg=` reads as unavailable.
//
// The server never sends a quote's real words where the reader may not see
// them: it writes one of SERVER_QUOTE_PLACEHOLDERS in their place
// (`projectInlineQuoteContent`). A room broadcast (`message:new`,
// `message:updated`) carries no `quoteStatuses` and only the "unavailable"
// placeholder for every quote, until this reader's own `resolved-quotes`
// answer comes (resolvedQuotesHydrationStore.ts). So a placeholder with no
// status is read as the status it names, never shown as words.

export type QuoteBlockStatusKind = "deleted" | "edited" | "unavailable";

export interface QuoteBlockStatus {
  index: number;
  /** The short id or UUID as the quote block's `msg=` line writes it. */
  msgId: string;
  status: QuoteBlockStatusKind;
}

export type QuoteBlockStatuses = ReadonlyMap<number, QuoteBlockStatus>;

/** The statuses as sent, and what each draws as. */
const KINDS: ReadonlyMap<unknown, QuoteBlockStatusKind> = new Map<unknown, QuoteBlockStatusKind>([
  ["deleted", "deleted"],
  ["hidden", "deleted"],
  ["edited", "edited"],
  ["unavailable", "unavailable"],
]);

function parseStatus(key: string, value: unknown): QuoteBlockStatus | null {
  if (typeof value !== "object" || value === null) return null;
  const { index, msgId, status } = value as Record<string, unknown>;
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || String(index) !== key) return null;
  if (typeof msgId !== "string" || !msgId) return null;
  const kind = KINDS.get(status);
  if (!kind) return null;
  return { index, msgId, status: kind };
}

/** Statuses from a `quoteStatuses` value as sent, by block index; null when there are none this client reads. */
export function parseQuoteStatuses(raw: unknown): QuoteBlockStatuses | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const map = new Map<number, QuoteBlockStatus>();
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = parseStatus(key, value);
    if (parsed) map.set(parsed.index, parsed);
  }
  return map.size > 0 ? map : null;
}

/** The message's own `quoteStatuses` (a list page's copy). */
export function quoteStatusesOf(message: object): QuoteBlockStatuses | null {
  return parseQuoteStatuses((message as Record<string, unknown>).quoteStatuses);
}

/** Whether a quote block's `msg=` (lowercased short id or UUID, as parsed) and a status's `msgId` name the same message. */
function sameQuoteRef(refId: string, msgId: string): boolean {
  const a = refId.toLowerCase();
  const b = msgId.toLowerCase();
  if (a === b) return true;
  // One side a short id (the UUID's first 8), the other the full UUID.
  return (a.length === 8 && b.startsWith(a)) || (b.length === 8 && a.startsWith(b));
}

/**
 * The words the server writes in a quote's place (raft-shared
 * `projectInlineQuoteContent`, quoteReplyService.ts), and what each means.
 */
export const SERVER_QUOTE_PLACEHOLDERS: Readonly<Record<string, QuoteBlockStatusKind>> = {
  "(quoted message deleted)": "deleted",
  "(quoted text was edited)": "edited",
  "(quoted message unavailable)": "unavailable",
};

/** The status a block's excerpt names when it is one of the server's placeholders, else null. */
export function quotePlaceholderStatus(excerpt: string): QuoteBlockStatusKind | null {
  return SERVER_QUOTE_PLACEHOLDERS[excerpt.trim()] ?? null;
}

/**
 * What this block shows instead of its chip, if anything: its status
 * (unavailable when the status names another message), else the status its
 * placeholder excerpt names.
 */
export function quoteBlockStatusFor(
  statuses: QuoteBlockStatuses | null | undefined,
  block: { blockIndex: number; refId: string; excerpt?: string },
): QuoteBlockStatusKind | null {
  const entry = statuses?.get(block.blockIndex);
  if (entry) return sameQuoteRef(block.refId, entry.msgId) ? entry.status : "unavailable";
  return block.excerpt === undefined ? null : quotePlaceholderStatus(block.excerpt);
}

export type BareQuoteRefSegment = { kind: "text"; text: string } | { kind: "bare_ref"; refId: string };

const BLOCKQUOTE_LINE_RE = /^\s{0,3}> ?(.*)$/;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})/;
const QUOTE_REF_RE = /^msg=([0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * Splits out of text (what the shared parser left as text) each blockquote
 * that holds nothing but a `msg=<id>` line: a quote whose words are gone. The
 * shared parser needs words before `msg=`, so it neither counts nor resolves
 * these (no block index, no status: the server's indices skip them too); drawn
 * as text they would read "msg=5a1e0c3d". Fenced code stays text. The same
 * array of one text segment back when there is none.
 */
export function splitBareQuoteRefs(text: string): BareQuoteRefSegment[] {
  if (!text.includes("msg=")) return [{ kind: "text", text }];
  const lines = text.split("\n");
  const out: BareQuoteRefSegment[] = [];
  let textLines: string[] = [];
  let quoteLines: string[] = [];
  let fence: { ch: string; len: number } | null = null;
  const flushText = () => {
    const joined = textLines.join("\n").replace(/^\n+|\n+$/g, "");
    if (joined.trim()) out.push({ kind: "text", text: joined });
    textLines = [];
  };
  const flushQuote = () => {
    if (!quoteLines.length) return;
    const inner = quoteLines.map((line) => BLOCKQUOTE_LINE_RE.exec(line)![1].trim()).filter(Boolean);
    const ref = inner.length === 1 ? QUOTE_REF_RE.exec(inner[0]!) : null;
    if (ref) {
      flushText();
      out.push({ kind: "bare_ref", refId: ref[1]!.toLowerCase() });
    } else {
      textLines.push(...quoteLines);
    }
    quoteLines = [];
  };
  for (const line of lines) {
    if (fence) {
      textLines.push(line);
      if (new RegExp(`^\\s{0,3}${fence.ch}{${fence.len},}\\s*$`).test(line)) fence = null;
      continue;
    }
    if (BLOCKQUOTE_LINE_RE.test(line)) {
      quoteLines.push(line);
      continue;
    }
    flushQuote();
    const open = FENCE_OPEN_RE.exec(line);
    if (open && (open[1]![0] === "~" || !line.slice(open.index + open[0].length).includes("`"))) {
      fence = { ch: open[1]![0]!, len: open[1]!.length };
    }
    textLines.push(line);
  }
  flushQuote();
  flushText();
  return out.some((segment) => segment.kind === "bare_ref") ? out : [{ kind: "text", text }];
}
