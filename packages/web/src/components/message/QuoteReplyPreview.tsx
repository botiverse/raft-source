import { useCallback } from "react";
import { useIntl } from "react-intl";
import type { ResolvedInlineQuote } from "@botiverse/raft-shared";
import { QuoteChipContent } from "./QuoteChip";
import {
  QUOTE_CHIP_FRAME_CLASS,
  QUOTE_CHIP_MAIN_CLASS,
  QUOTE_CHIP_STATIC_CLASS,
  quoteChipExcerpt,
  quoteChipFrameStateClass,
} from "./quoteChipModel";
import { useJumpToQuotedMessage } from "./useJumpToQuotedMessage";

export interface QuoteReplyPreviewProps {
  messageId: string;
  blockIndex: number;
  excerpt: string;
  quote: ResolvedInlineQuote;
  /** Read-only share screenshot projection renders non-interactively. */
  readOnly?: boolean;
  /**
   * What the chip says instead of the reply's own excerpt (#proj-chat:#64,
   * quoteBlockStatus.ts): "The quoted text was edited", for a passage edited
   * out of the message; the jump then goes to the message, nothing highlighted.
   */
  excerptOverride?: { text: string; passageGone: true };
}

/**
 * A server-verified `> <excerpt>\n> msg=<id>` block in a message body, as the
 * same quote chip the composer shows (raft-design conversation.md "Quotes in
 * the composer and the message"): the author's avatar, the author and a
 * one-line excerpt, without ×. Pressing the chip goes to the quoted message,
 * as in the composer (a passage is highlighted there; a message that can't be
 * opened shows the "isn't available" toast). There is no expanded state.
 *
 * Marks `[data-quote-reply-preview="true"]` so right-clicking inside the quote
 * block hides the redundant "Quote" context-menu item and text-selection
 * quoting ignores selections originating inside the quote preview. The
 * message's content (what agents read) is unchanged.
 */
export function QuoteReplyPreview({
  messageId,
  blockIndex,
  excerpt,
  quote,
  readOnly = false,
  excerptOverride,
}: QuoteReplyPreviewProps) {
  const { formatMessage } = useIntl();
  const { jumpToQuotedMessage, jumping } = useJumpToQuotedMessage();

  const chipExcerpt = (excerptOverride ? excerptOverride.text : quoteChipExcerpt(excerpt, quote.isPartial))
    || formatMessage({ id: "message.quoteReply.emptyExcerpt" });
  const highlightPassage = quote.isPartial && !excerptOverride;
  const testId = blockIndex === 0
    ? `message-quote-reply-${messageId}`
    : `message-quote-reply-${messageId}-${blockIndex}`;
  const labelValues = { author: quote.author.name, excerpt: chipExcerpt.slice(0, 120) };

  const handleJump = useCallback(() => {
    void jumpToQuotedMessage(quote.messageId, highlightPassage ? excerpt : undefined);
  }, [excerpt, highlightPassage, jumpToQuotedMessage, quote.messageId]);

  const content = (
    <QuoteChipContent
      messageId={quote.messageId}
      authorName={quote.author.name}
      authorType={quote.author.type}
      excerpt={chipExcerpt}
    />
  );

  if (readOnly) {
    return (
      <div
        data-testid={testId}
        data-quote-reply-preview="true"
        data-quote-target-id={quote.messageId}
        className="my-1.5 first:mt-0"
      >
        <div
          role="group"
          aria-label={formatMessage({ id: "message.quoteReply.chipGroupLabel" }, labelValues)}
          className={`${QUOTE_CHIP_FRAME_CLASS} ${quoteChipFrameStateClass({})}`}
        >
          <span className={QUOTE_CHIP_STATIC_CLASS}>{content}</span>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid={testId}
      data-quote-reply-preview="true"
      data-quote-target-id={quote.messageId}
      className="my-1.5 first:mt-0"
    >
      <div data-quote-chip="" className={`${QUOTE_CHIP_FRAME_CLASS} ${quoteChipFrameStateClass({ interactive: true })}`}>
        <button
          type="button"
          disabled={jumping}
          onClick={handleJump}
          aria-label={formatMessage({ id: "message.quoteReply.chipJumpAria" }, labelValues)}
          data-testid={`${testId}-chip`}
          className={`${QUOTE_CHIP_MAIN_CLASS} select-none`}
        >
          {content}
        </button>
      </div>
    </div>
  );
}
