import { memo, useMemo } from "react";
import {
  formatPlainBlockquote,
  isAttachmentsOnlyPlaceholder,
  hasSameConversationQuoteRef,
  parseMessageQuoteSegments,
} from "@botiverse/raft-shared";
import type { ParsedQuoteBlock, ResolvedInlineQuotesMap } from "@botiverse/raft-shared";
import { useHydratedQuoteContent, useHydratedQuoteStatuses, useHydratedResolvedQuotes, useQuoteHydrationPending } from "../../store/resolvedQuotesHydrationStore";
import { MessageMarkdownBody } from "./MessageMarkdownBody";
import type { MessageMarkdownBodyProps } from "./MessageMarkdownBody";
import { QuoteReplyPreview } from "./QuoteReplyPreview";
import { useIntl } from "react-intl";
import { parseQuoteStatuses, quoteBlockStatusFor, splitBareQuoteRefs } from "./quoteBlockStatus";
import type { BareQuoteRefSegment, QuoteBlockStatuses } from "./quoteBlockStatus";
import { QUOTE_CHIP_FRAME_CLASS, QUOTE_CHIP_STATIC_CLASS, quoteChipFrameStateClass } from "./quoteChipModel";

export interface QuoteReplyBlocksProps extends MessageMarkdownBodyProps {
  messageId: string;
  resolvedQuotes?: ResolvedInlineQuotesMap;
  readOnly?: boolean;
  /**
   * The message has attachments: a text after its quotes that is only the
   * attachments-only placeholder (a quote sent with files and no words,
   * useComposerQuoteController) is not drawn.
   */
  hasAttachments?: boolean;
  /** What became of each quoted message, from the message's own copy (quoteBlockStatus.ts); a refreshed answer wins. */
  quoteStatuses?: QuoteBlockStatuses | null;
}

/**
 * A quote whose message can't be shown (#proj-chat:#64): one muted line in
 * the chip's box, no author, time or link. With no text, the empty box held
 * while this reader's answer is on its way.
 */
function QuoteStatusLine({ testId, text }: { testId: string; text: string | null }) {
  return (
    <div data-testid={testId} data-quote-reply-preview="true" aria-busy={text === null || undefined} className="my-1.5 first:mt-0">
      <div className={`${QUOTE_CHIP_FRAME_CLASS} ${quoteChipFrameStateClass({})} ${text === null ? "md:pointer-fine:w-40" : ""}`}>
        <span className={QUOTE_CHIP_STATIC_CLASS}>
          {text !== null && <span className="min-w-0 truncate">{text}</span>}
        </span>
      </div>
    </div>
  );
}

/**
 * Renders a message's Markdown content with same-conversation inline Quote
 * Reply (`> <excerpt>\n> msg=<id>`) support:
 * - Verified blocks (present in per-viewer `resolvedQuotes`) render as
 *   interactive `QuoteReplyPreview` bars with author, timestamp, and jump.
 * - A block whose quoted message was deleted, edited out, or isn't this
 *   reader's to see (`quoteStatuses`, or the server's placeholder words:
 *   quoteBlockStatus.ts) renders as one muted status line.
 * - A blockquote holding only `msg=<id>` (its words gone) renders as the
 *   "can't view" line, never as the raw `msg=` text.
 * - Other unresolved / degraded blocks (cross-conversation, spoofed excerpt)
 *   hide the trailing `msg=<id>` line in Web display and render as clean
 *   plain Markdown blockquotes while `messages.content` and agent reads stay
 *   verbatim.
 * - Supports interleaved multi-point quotes in one message with zero overhead
 *   when `content` has no `msg=<id>` quote line.
 */
export const QuoteReplyBlocks = memo(function QuoteReplyBlocks({
  messageId,
  resolvedQuotes,
  readOnly = false,
  hasAttachments = false,
  quoteStatuses,
  content: ownContent,
  ...markdownProps
}: QuoteReplyBlocksProps) {
  const { formatMessage } = useIntl();
  // A refreshed answer (a quoted message changed since this copy) brings its
  // own content too: the server writes a whole quote's current words into it.
  const hydratedContent = useHydratedQuoteContent(messageId);
  const content = hydratedContent ?? ownContent;
  const mightHaveInlineQuote = hasSameConversationQuoteRef(content);
  const hydratedQuotes = useHydratedResolvedQuotes(messageId);
  const effectiveResolvedQuotes = resolvedQuotes ?? hydratedQuotes;
  // A refreshed answer (the quoted message changed since this copy) wins over the copy's own.
  const hydratedStatuses = useHydratedQuoteStatuses(messageId);
  const effectiveStatuses = useMemo(
    () => (hydratedStatuses !== undefined ? parseQuoteStatuses(hydratedStatuses) : quoteStatuses ?? null),
    [hydratedStatuses, quoteStatuses],
  );

  // What a chip says for a passage edited out of its message (one object for every such chip).
  const passageEditedOverride = useMemo(
    () => ({ text: formatMessage({ id: "message.quoteReply.passageEdited" }), passageGone: true as const }),
    [formatMessage],
  );
  // A room broadcast's copy has the server's placeholder where each quote's
  // words go until this reader's answer comes: hold an empty box meanwhile.
  const hydrationPending = useQuoteHydrationPending(messageId);

  const segments = useMemo(
    () => (mightHaveInlineQuote
      ? parseMessageQuoteSegments(content).flatMap((segment): Array<ParsedQuoteBlock | BareQuoteRefSegment> => (
        segment.kind === "text" ? splitBareQuoteRefs(segment.text) : [segment]
      ))
      : null),
    [content, mightHaveInlineQuote],
  );

  if (!segments || !segments.some((seg) => seg.kind !== "text")) {
    return <MessageMarkdownBody {...markdownProps} content={content} />;
  }

  return (
    <>
      {segments.map((segment, index) => {
        if (segment.kind === "bare_ref") {
          return (
            <QuoteStatusLine
              key={`quote-bare-${index}`}
              testId={`message-quote-status-${messageId}-bare-${index}`}
              text={formatMessage({ id: "message.quoteReply.cantView" })}
            />
          );
        }
        if (segment.kind === "quote_block") {
          const status = quoteBlockStatusFor(effectiveStatuses, segment);
          const statusTestId = `message-quote-status-${messageId}-${segment.blockIndex}`;
          // Deleted, or not this reader's to see: one line, never its words.
          if (status === "deleted" || status === "unavailable") {
            const waiting = status === "unavailable" && hydrationPending && !effectiveStatuses?.has(segment.blockIndex);
            return (
              <QuoteStatusLine
                key={`quote-status-${segment.blockIndex}`}
                testId={statusTestId}
                text={waiting ? null : formatMessage({ id: status === "deleted" ? "message.quoteReply.deleted" : "message.quoteReply.cantView" })}
              />
            );
          }
          const resolved = effectiveResolvedQuotes?.[String(segment.blockIndex)];
          if (resolved) {
            // The passage was edited out: say so, the jump still goes to the message.
            const excerptOverride = status === "edited" ? passageEditedOverride : undefined;
            return (
              <QuoteReplyPreview
                key={`quote-${segment.blockIndex}`}
                messageId={messageId}
                blockIndex={segment.blockIndex}
                excerpt={segment.excerpt}
                quote={resolved}
                readOnly={readOnly}
                excerptOverride={excerptOverride}
              />
            );
          }
          if (status === "edited") {
            return <QuoteStatusLine key={`quote-status-${segment.blockIndex}`} testId={statusTestId} text={formatMessage({ id: "message.quoteReply.passageEdited" })} />;
          }
          // Degraded same-conversation quote block: strip trailing `msg=<id>`
          // in Web display and render as a clean plain Markdown blockquote.
          return (
            <div
              key={`quote-degraded-${segment.blockIndex}`}
              data-quote-reply-degraded="true"
              className="my-1.5 first:mt-0"
            >
              <MessageMarkdownBody
                {...markdownProps}
                mapQuoteSelection={false}
                content={formatPlainBlockquote(segment.excerpt)}
              />
            </div>
          );
        }
        if (hasAttachments && index === segments.length - 1 && isAttachmentsOnlyPlaceholder(segment.text)) return null;
        return (
          <MessageMarkdownBody
            key={`text-${index}`}
            {...markdownProps}
            content={segment.text}
          />
        );
      })}
    </>
  );
});
