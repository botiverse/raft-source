import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { ChangeEvent, CSSProperties, ClipboardEvent, FocusEvent, KeyboardEvent, PointerEvent, SyntheticEvent } from "react";
import { MessageSquarePlus, X } from "lucide-react";
import { useIntl } from "react-intl";
import {
  Badge,
  ComposerInput,
  ScrollArea,
} from "@botiverse/raft-ui";
import { KbdShortcut } from "@botiverse/raft-ui/wip";
import type { KbdKeyName } from "@botiverse/raft-ui/wip";
import { MAX_INLINE_QUOTES_PER_MESSAGE } from "@botiverse/raft-shared";
import Tooltip from "../../components/ui/Tooltip";
import { QuoteChipContent } from "../../components/message/QuoteChip";
import {
  QUOTE_CHIP_FRAME_CLASS,
  QUOTE_CHIP_ICON_BUTTON_CLASS,
  QUOTE_CHIP_INSERT_HIT_CLASS,
  QUOTE_CHIP_MAIN_CLASS,
  QUOTE_CHIP_REMOVE_HIT_CLASS,
  quoteChipExcerpt,
  quoteChipFrameStateClass,
} from "../../components/message/quoteChipModel";
import { useJumpToQuotedMessage } from "../../components/message/useJumpToQuotedMessage";
import { keyboardPlatform } from "../../utils/keyboardShortcuts";
import { textDirection } from "../../utils/textDirection";
import { countComposerQuotes } from "./composerQuoteModel";
import type { ComposerQuoteBlock, ComposerTextBlock } from "./composerQuoteModel";
import type { ComposerQuoteController } from "./useComposerQuoteController";

const QUIET_QUOTE_BADGE_THRESHOLD = 7;
const BACKSPACE_KBD_KEYS: readonly KbdKeyName[] = ["Backspace"];

export interface ComposerQuoteBlocksProps {
  controller: ComposerQuoteController;
  textareaId?: string;
  composerFontStyle: CSSProperties | undefined;
  placeholder: string;
  maxLength?: number;
  onTextBlockChange: (blockId: string, value: string, cursorPos: number, el: HTMLTextAreaElement) => void;
  onTextBlockKeyDown: (blockId: string, blockIndex: number, e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
  /** The expanded composer (#triage:#615): the blocks scroll in the whole height it has. */
  fill?: boolean;
}

interface QuoteStripRowProps {
  block: ComposerQuoteBlock;
  quoteOrdinal: number;
  quoteCount: number;
  isStackedBeforeQuote: boolean;
  isArmed: boolean;
  isFlashing: boolean;
  onRemove: (id: string) => void;
  onInsertBelow: (id: string) => void;
}

function QuoteStripRow({
  block,
  quoteOrdinal,
  quoteCount,
  isStackedBeforeQuote,
  isArmed,
  isFlashing,
  onRemove,
  onInsertBelow,
}: QuoteStripRowProps) {
  const { formatMessage } = useIntl();
  const { jumpToQuotedMessage, jumping } = useJumpToQuotedMessage();
  const q = block.quote;
  const excerpt = quoteChipExcerpt(q.excerpt, q.isPartial) || formatMessage({ id: "message.quoteReply.emptyExcerpt" });

  const handleJump = useCallback(() => {
    void jumpToQuotedMessage(q.messageId, q.isPartial ? q.excerpt : undefined);
  }, [jumpToQuotedMessage, q.excerpt, q.isPartial, q.messageId]);

  const preventBlur = useCallback((e: PointerEvent) => {
    e.preventDefault();
  }, []);

  const handleInsertBelow = useCallback(() => onInsertBelow(block.id), [block.id, onInsertBelow]);
  const handleRemove = useCallback(() => onRemove(block.id), [block.id, onRemove]);

  const removeTestId = quoteOrdinal === 0 ? "composer-quote-clear" : `composer-quote-remove-${quoteOrdinal}`;

  // One quote to a screen reader: a group named "Quote from {author}: {excerpt}"
  // holding its controls (jump, ×, and reply below when quotes are stacked).
  // Armed: the chip turns danger and the hint follows it (beside it on desktop,
  // on the next line on a phone, where the chip is full width).
  return (
    <div
      role="group"
      aria-label={formatMessage(
        { id: "message.quoteReply.chipGroupLabel" },
        { author: q.authorName, excerpt: excerpt.slice(0, 120) },
      )}
      data-testid={quoteOrdinal === 0 && quoteCount === 1 ? "composer-quote-bar" : `composer-quote-card-${quoteOrdinal}`}
      data-quote-block-id={block.id}
      data-quote-armed={isArmed ? "true" : undefined}
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
    >
      <div
        data-quote-chip=""
        className={`${QUOTE_CHIP_FRAME_CLASS} pr-0.5 ${quoteChipFrameStateClass({ armed: isArmed, flashing: isFlashing, interactive: true })}`}
      >
        <button
          type="button"
          disabled={jumping}
          onClick={handleJump}
          aria-label={formatMessage(
            { id: "message.quoteReply.composerJumpAria" },
            { author: q.authorName },
          )}
          className={QUOTE_CHIP_MAIN_CLASS}
        >
          <QuoteChipContent
            messageId={q.messageId}
            authorName={q.authorName}
            authorType={q.authorType}
            excerpt={excerpt}
          />
        </button>

        {/* Inside the chip, before ×, so every × stays in one column on a phone. */}
        {isStackedBeforeQuote ? (
          <Tooltip content={formatMessage({ id: "message.quoteReply.insertReplyBelow" })}>
            <button
              type="button"
              onPointerDown={preventBlur}
              onClick={handleInsertBelow}
              aria-label={formatMessage({ id: "message.quoteReply.insertReplyBelow" })}
              data-testid={`composer-quote-insert-below-${quoteOrdinal}`}
              className={`${QUOTE_CHIP_ICON_BUTTON_CLASS} ${QUOTE_CHIP_INSERT_HIT_CLASS}`}
            >
              <MessageSquarePlus aria-hidden="true" />
            </button>
          </Tooltip>
        ) : null}

        <Tooltip content={formatMessage({ id: "message.quoteReply.clearQuote" })}>
          <button
            type="button"
            onPointerDown={preventBlur}
            onClick={handleRemove}
            aria-label={formatMessage({ id: "message.quoteReply.clearQuote" })}
            data-testid={removeTestId}
            className={`${QUOTE_CHIP_ICON_BUTTON_CLASS} ${QUOTE_CHIP_REMOVE_HIT_CLASS}${isArmed ? " text-danger-strong" : ""}`}
          >
            <X aria-hidden="true" />
          </button>
        </Tooltip>
      </div>

      {isArmed ? (
        <span
          data-testid={`composer-quote-armed-hint-${quoteOrdinal}`}
          aria-live="polite"
          className="flex shrink-0 items-center gap-1 whitespace-nowrap text-caption font-medium text-danger-strong"
        >
          {formatMessage(
            { id: "message.quoteReply.backspaceAgainToRemove" },
            {
              key: (
                <KbdShortcut
                  key="key"
                  keys={BACKSPACE_KBD_KEYS}
                  platform={keyboardPlatform()}
                />
              ),
            },
          )}
        </span>
      ) : null}
    </div>
  );
}

interface SegmentedTextBlockRowProps {
  block: ComposerTextBlock;
  blockIndex: number;
  isPrimary: boolean;
  isTrailing: boolean;
  textareaId?: string;
  ariaLabel?: string;
  composerFontStyle: CSSProperties | undefined;
  placeholder: string;
  maxLength?: number;
  onChange: (blockId: string, value: string, cursorPos: number, el: HTMLTextAreaElement) => void;
  onFocus: (blockId: string, el: HTMLTextAreaElement) => void;
  onSelect: (blockId: string, offset: number, el: HTMLTextAreaElement) => void;
  onBlur: (blockId: string) => void;
  onKeyDown: (blockId: string, blockIndex: number, e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
  registerElement: (blockId: string, el: HTMLTextAreaElement | null) => void;
}

function SegmentedTextBlockRow({
  block,
  blockIndex,
  isPrimary,
  isTrailing,
  textareaId,
  ariaLabel,
  composerFontStyle,
  placeholder,
  maxLength,
  onChange,
  onFocus,
  onSelect,
  onBlur,
  onKeyDown,
  onPaste,
  onCompositionStart,
  onCompositionEnd,
  registerElement,
}: SegmentedTextBlockRowProps) {
  const localRef = useRef<HTMLTextAreaElement | null>(null);

  const setRef = useCallback(
    (el: HTMLTextAreaElement | null) => {
      localRef.current = el;
      registerElement(block.id, el);
    },
    [block.id, registerElement],
  );

  // Imperative DOM sync (same uncontrolled pattern as MessageInput, kabi-desktop #133)
  // so typing never rewrites text nodes and external merges stay in sync before paint.
  useLayoutEffect(() => {
    const el = localRef.current;
    if (!el) return;
    if (el.value !== block.text) {
      el.value = block.text;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight || 24, 160)}px`;
  }, [block.text]);

  const handleChange = useCallback(
    (e: ChangeEvent<HTMLTextAreaElement>) => {
      const el = e.currentTarget;
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight || 24, 160)}px`;
      onChange(block.id, el.value, el.selectionStart ?? el.value.length, el);
    },
    [block.id, onChange],
  );

  const handleFocus = useCallback(
    (e: FocusEvent<HTMLTextAreaElement>) => onFocus(block.id, e.currentTarget),
    [block.id, onFocus],
  );

  const handleSelect = useCallback(
    (e: SyntheticEvent<HTMLTextAreaElement>) => onSelect(block.id, e.currentTarget.selectionStart ?? 0, e.currentTarget),
    [block.id, onSelect],
  );

  const handleBlur = useCallback(() => onBlur(block.id), [block.id, onBlur]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => onKeyDown(block.id, blockIndex, e),
    [block.id, blockIndex, onKeyDown],
  );

  const resolvedId = isPrimary ? textareaId : (textareaId ? `${textareaId}-${block.id}` : undefined);

  return (
    <ComposerInput
      id={resolvedId}
      aria-label={ariaLabel}
      data-testid={isPrimary ? "composer-textarea" : `composer-segment-textarea-${blockIndex}`}
      data-composer-block-id={block.id}
      dir={textDirection(block.text) ?? "auto"}
      style={composerFontStyle}
      ref={setRef}
      onChange={handleChange}
      onFocus={handleFocus}
      onSelect={handleSelect}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
      onPaste={onPaste}
      onCompositionStart={onCompositionStart}
      onCompositionEnd={onCompositionEnd}
      placeholder={isTrailing ? placeholder : ""}
      maxLength={maxLength}
      rows={1}
    />
  );
}

/**
 * Calm interleaved quote composer rendered inside `<Composer>` whenever
 * `quoteCount >= 1`:
 *
 * - Every quote, at the top or between paragraphs, is one quote chip
 *   (`QuoteChipContent`, raft-design conversation.md "Quotes in the composer and the message"): the
 *   author's avatar, the author, a one-line excerpt ("…" for a passage), and ×
 *   inside the chip. Full width on a phone so the × line up.
 * - Stacked quotes add a reply-below button (`MessageSquarePlus`) inside the
 *   chip before × across Web, Desktop, and Mobile to open an inline reply slot.
 * - Backspace in an empty interleaved/intro slot collapses only that empty row;
 *   Backspace at caret 0 directly below a quote row uses two-step arm + delete.
 * - ArrowUp at caret 0 above the first quote opens an intro line seamlessly.
 */
export function ComposerQuoteBlocks({
  controller,
  textareaId,
  composerFontStyle,
  placeholder,
  maxLength,
  onTextBlockChange,
  onTextBlockKeyDown,
  onPaste,
  onCompositionStart,
  onCompositionEnd,
  fill = false,
}: ComposerQuoteBlocksProps) {
  const { formatMessage } = useIntl();
  const {
    blocks,
    activeTextBlockId,
    armedDeleteQuoteId,
    duplicateFlashBlockId,
    handleTextBlockFocus: onTextBlockFocus,
    handleTextBlockSelect: onTextBlockSelect,
    handleTextBlockBlur: onTextBlockBlur,
    handleRemoveQuote: onRemoveQuote,
    handleInsertGapAfterQuote: onInsertGapAfterQuote,
    registerTextBlockElement,
  } = controller;

  const quoteCount = countComposerQuotes(blocks);
  const isSingleSimple = quoteCount === 1 && blocks.length === 2 && blocks[0]?.kind === "quote" && blocks[1]?.kind === "text";

  const quoteOrdinalByBlockId = useMemo(() => {
    const map = new Map<string, number>();
    let ordinal = 0;
    for (const block of blocks) {
      if (block.kind === "quote") {
        map.set(block.id, ordinal);
        ordinal += 1;
      }
    }
    return map;
  }, [blocks]);

  const firstTextId = blocks.find((b): b is ComposerTextBlock => b.kind === "text")?.id ?? "";
  const effectivePrimaryId = blocks.some((b) => b.kind === "text" && b.id === activeTextBlockId)
    ? activeTextBlockId
    : firstTextId;

  const content = blocks.map((block, index) => {
    if (block.kind === "quote") {
      const quoteOrdinal = quoteOrdinalByBlockId.get(block.id) ?? 0;
      const isStackedBeforeQuote = blocks[index + 1]?.kind === "quote";

      return (
        <QuoteStripRow
          key={block.id}
          block={block}
          quoteOrdinal={quoteOrdinal}
          quoteCount={quoteCount}
          isStackedBeforeQuote={isStackedBeforeQuote}
          isArmed={armedDeleteQuoteId === block.id}
          isFlashing={duplicateFlashBlockId === block.id}
          onRemove={onRemoveQuote}
          onInsertBelow={onInsertGapAfterQuote}
        />
      );
    }

    const isPrimary = block.id === effectivePrimaryId;
    const isTrailing = index === blocks.length - 1;
    const prevBlock = blocks[index - 1];
    const nextBlock = blocks[index + 1];
    const needsAriaLabel = !isPrimary || !isTrailing || !textareaId;
    let ariaLabel: string | undefined;
    if (needsAriaLabel) {
      if (prevBlock?.kind === "quote") {
        ariaLabel = formatMessage(
          { id: "message.quoteReply.replyBelowQuoteAria" },
          { author: prevBlock.quote.authorName },
        );
      } else if (nextBlock?.kind === "quote") {
        ariaLabel = formatMessage(
          { id: "message.quoteReply.replyBeforeQuoteAria" },
          { author: nextBlock.quote.authorName },
        );
      } else {
        ariaLabel = placeholder;
      }
    }

    return (
      <SegmentedTextBlockRow
        key={block.id}
        block={block}
        blockIndex={index}
        isPrimary={isPrimary}
        isTrailing={isTrailing}
        textareaId={textareaId}
        ariaLabel={ariaLabel}
        composerFontStyle={composerFontStyle}
        placeholder={placeholder}
        maxLength={maxLength}
        onChange={onTextBlockChange}
        onFocus={onTextBlockFocus}
        onSelect={onTextBlockSelect}
        onBlur={onTextBlockBlur}
        onKeyDown={onTextBlockKeyDown}
        onPaste={onPaste}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        registerElement={registerTextBlockElement}
      />
    );
  });

  if (isSingleSimple && !fill) {
    return (
      <div
        data-testid="composer-quote-blocks"
        data-quote-count={quoteCount}
        className="flex flex-col gap-1.5"
      >
        {content}
      </div>
    );
  }

  return (
    <ScrollArea
      data-testid="composer-quote-blocks"
      data-quote-count={quoteCount}
      className={fill ? "min-h-0 flex-1" : "max-h-[34dvh] sm:max-h-[38vh]"}
      contentClassName="flex flex-col gap-1.5"
    >
      {content}
    </ScrollArea>
  );
}

/** Quiet toolbar counter shown only when approaching or reaching the 10-quote cap. */
export function ComposerQuoteCountBadge({ count }: { count: number }) {
  const { formatMessage } = useIntl();
  if (count < QUIET_QUOTE_BADGE_THRESHOLD) return null;
  const nearLimit = count >= MAX_INLINE_QUOTES_PER_MESSAGE;
  const badgeText = [count, MAX_INLINE_QUOTES_PER_MESSAGE].join("/");
  return (
    <Badge
      appearance="soft"
      variant={nearLimit ? "warning" : "muted"}
      data-testid="composer-quote-count"
      aria-label={formatMessage({ id: "message.quoteReply.quoteCountLabel" }, { count, max: MAX_INLINE_QUOTES_PER_MESSAGE })}
      className="shrink-0 tabular-nums"
    >
      {badgeText}
    </Badge>
  );
}
