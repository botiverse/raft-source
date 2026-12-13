// Where a message's body names an IM (Slack/Feishu) member.
//
// The server puts `externalMentionSpans` on a bridged message row for each
// member picked in the IM, and on a Raft member's or agent's row for each
// `@名字` / `@名字（Slack）` that reached an IM member at send: the label as
// written (for example `+slack:tygg`, `@tygg`, `@Bob Smith（飞书）`), where it is in
// `content` (JS string indices, UTF-16 code units, end exclusive) and the
// member's projection id. The body shows a chip for the member there, and only
// there: text that merely reads the same elsewhere (typed by hand, or a second
// member with the same name) is not that member. The label is opaque: nothing
// here reads its form; it is checked to be exactly what `content` holds at its
// place, and no chip is drawn when it is not.
//
// Like `delegatedBy` (delegatedMessage.ts), the field is outside the canonical
// message manifest's fold surface (shared
// `CANONICAL_MESSAGE_EXCLUSIONS.emittedUnconsumed`), so it is not part of the
// web `Message` type: this module is its one reader.

/** One picked member's place in a bridged body. */
export interface ExternalMentionSpan {
  /** The member's projection id (an `external` mention's id). */
  id: string;
  /** The exact text the body holds at `[start, end)`. */
  label: string;
  start: number;
  end: number;
}

export const NO_EXTERNAL_MENTION_SPANS: readonly ExternalMentionSpan[] = Object.freeze([]);

function isExternalMentionSpan(value: unknown): value is ExternalMentionSpan {
  if (!value || typeof value !== "object") return false;
  const span = value as Record<string, unknown>;
  return typeof span.id === "string" && span.id.length > 0
    && typeof span.label === "string" && span.label.length > 0
    && Number.isSafeInteger(span.start) && Number.isSafeInteger(span.end)
    && (span.start as number) >= 0 && (span.end as number) > (span.start as number);
}

/** The well-formed spans a message row carries; none for any other row. */
export function externalMentionSpansOf(message: object): readonly ExternalMentionSpan[] {
  const spans = (message as { externalMentionSpans?: unknown }).externalMentionSpans;
  if (!Array.isArray(spans) || spans.length === 0) return NO_EXTERNAL_MENTION_SPANS;
  const valid = spans.filter(isExternalMentionSpan);
  return valid.length === 0 ? NO_EXTERNAL_MENTION_SPANS : valid;
}
