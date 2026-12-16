// Zero-dependency single-line folding & preview truncation shared by both
// web quote excerpts (`quoteReply.ts`) and agent inbox / message formatting
// (`agentMessageText.ts`, `agentInboxApp.ts`). Kept in a leaf module so web
// callers do not pull agent CLI/server hint & frame formatters into the
// initial bundle.

/**
 * Every separator a universal-newline reader (Python `str.splitlines()`, etc.)
 * breaks on, not just `\n`: a body could otherwise start an unprefixed line
 * with a lone `\r`, NEL or U+2028. `\r\n` is matched first as one separator.
 * Exported without the `g` flag so callers' `.test()` / `.exec()` carry no
 * `lastIndex` state; global uses build their own from `.source`.
 */
export const AGENT_BODY_LINE_SEPARATOR = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;

// `\s` misses some of the separators above (\x1c–\x1e, \x85), so a fold on
// `\s+` alone leaves a break a universal-newline reader still splits on.
const AGENT_ONE_LINE_FOLD = new RegExp(`(?:${AGENT_BODY_LINE_SEPARATOR.source}|\\s)+`, "g");

/** Free text kept to one line (a title in a list, a preview): every run of whitespace and line separators becomes one space. */
export function foldAgentOneLineText(text: string): string {
  return text.replace(AGENT_ONE_LINE_FOLD, " ").trim();
}

/** Preview (title/summary) bounds — OS mint fail-closed; prevents multi-line action forgery. */
export const AGENT_INBOX_PREVIEW_MAX_CHARS = 120;

/**
 * Single-line preview of a message or item text: its first non-blank line,
 * folded to one line, at most `AGENT_INBOX_PREVIEW_MAX_CHARS`, never splitting
 * a surrogate pair; `previewTruncated` when anything was left out (later lines
 * or the cut). Callers that need third-party inert escaping pass
 * `transformFirstLine`.
 */
export function firstLinePreview(
  text: string | null | undefined,
  transformFirstLine?: (line: string) => string,
): { preview: string | null; previewTruncated: boolean } {
  if (!text) return { preview: null, previewTruncated: false };
  const firstLine = text.split(/\r\n|[\r\n\u0085\u2028\u2029]/).find((line) => line.trim()) ?? "";
  const folded = foldAgentOneLineText(transformFirstLine ? transformFirstLine(firstLine) : firstLine);
  if (!folded) return { preview: null, previewTruncated: false };
  const cutForLines = firstLine.length < text.trim().length;
  if (folded.length <= AGENT_INBOX_PREVIEW_MAX_CHARS) return { preview: folded, previewTruncated: cutForLines };
  let cut = AGENT_INBOX_PREVIEW_MAX_CHARS;
  const last = folded.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1; // never split a surrogate pair
  return { preview: folded.slice(0, cut), previewTruncated: true };
}
