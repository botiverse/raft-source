import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, RefObject } from "react";
import type { IntlShape } from "react-intl";
import { hasSameConversationQuoteRef, MAX_INLINE_QUOTES_PER_MESSAGE } from "@botiverse/raft-shared";
import type { ResolvedInlineQuotesMap } from "@botiverse/raft-shared";
import { showToast } from "../../components/toastBridge";
import { appendQuoteToComposer, SELECTED_TEXT_QUOTE_EVENT } from "../../components/message/selectedTextQuote";
import type { SelectedTextQuoteDetail } from "../../components/message/selectedTextQuote";
import {
  buildOptimisticResolvedQuotesFromBlocks,
  collapseEmptyExplicitGap,
  countComposerQuotes,
  createTextOnlyBlocks,
  hasComposerReplyText,
  insertQuoteAtCursor,
  insertTextGapAfterQuote,
  insertTextGapBeforeIndex,
  parseDraftToComposerBlocks,
  removeEmptyTextBlock,
  removeQuoteBlock,
  serializeComposerBlocks,
  updateTextBlock,
} from "./composerQuoteModel";
import type { ComposerBlock, ComposerTextBlock } from "./composerQuoteModel";
import {
  buildPendingQuoteFromEvent,
  clearPendingComposerQuote,
  getPendingComposerQuote,
  rememberComposerQuoteMeta,
  resolveQuoteMetaForDraft,
} from "./composerQuoteStore";
import type { PendingComposerQuote } from "./composerQuoteStore";
import { textareaComposerField } from "./composerField";
import type { ComposerField } from "./composerField";

export interface UseComposerQuoteControllerOptions {
  channelId: string;
  onSendOverride?: unknown;
  content: string;
  contentRef: RefObject<string>;
  /** The active composer field (the plain box, or the text segment the caret is in). */
  fieldRef: RefObject<ComposerField | null>;
  /** A text segment's textarea becomes the active field. */
  onBindTextarea: (el: HTMLTextAreaElement | null) => void;
  onCommitSerialized: (serialized: string) => void;
  setContent: (next: string | ((prev: string) => string)) => void;
  formatMessage: IntlShape["formatMessage"];
}

export interface ComposerQuoteController {
  blocks: ComposerBlock[];
  quoteCount: number;
  isSegmented: boolean;
  activeTextBlockId: string;
  armedDeleteQuoteId: string | null;
  duplicateFlashBlockId: string | null;
  hasReplyText: boolean;
  /** Clear all quote blocks on submit. */
  resetBlocks: () => void;
  /** Replace text inside the currently active text block (used by `@` mention / `#` channel insertion). */
  replaceActiveTextBlock: (nextText: string, nextCursor?: number) => void;
  /** Get current active text block text (falls back to `content` when not segmented). */
  getActiveTextValue: () => string;
  /** Build final wire content + optimistic `resolvedQuotes` for all quote blocks `"0"`..`"N-1"`. */
  buildSendPayload: (fallbackAttachmentsBody: string, hasFiles: boolean) => {
    hasReplyText: boolean;
    serializedDraft: string;
    messageContent: string;
    optimisticResolvedQuotes: ResolvedInlineQuotesMap | undefined;
  };
  registerTextBlockElement: (blockId: string, el: HTMLTextAreaElement | null) => void;
  handleTextBlockChange: (
    blockId: string,
    value: string,
    cursorPos: number,
    el: HTMLTextAreaElement,
    onActiveTextChange: (value: string, cursorPos: number, el: HTMLTextAreaElement) => void,
  ) => void;
  handleTextBlockFocus: (blockId: string, el: HTMLTextAreaElement) => void;
  handleTextBlockSelect: (blockId: string, offset: number, el: HTMLTextAreaElement) => void;
  handleTextBlockBlur: (blockId: string) => void;
  handleTextBlockKeyDown: (
    blockId: string,
    blockIndex: number,
    e: KeyboardEvent<HTMLTextAreaElement>,
    fallbackKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void,
  ) => void;
  handleRemoveQuote: (quoteBlockId: string) => void;
  handleInsertGapAfterQuote: (quoteBlockId: string) => void;
}

interface QuoteBlocksState {
  channelId: string;
  enabled: boolean;
  lastSerialized: string;
  blocks: ComposerBlock[];
  activeTextBlockId: string;
}

function defaultActiveTextBlockId(blocks: readonly ComposerBlock[]): string {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const b = blocks[i];
    if (b?.kind === "text") return b.id;
  }
  return blocks[0]?.id ?? "";
}

function parseDraftBlocks(
  draft: string,
  channelId: string,
  enabled: boolean,
  fallbackAuthor: string,
): ComposerBlock[] {
  if (!enabled) return createTextOnlyBlocks(draft);
  const legacyPending = getPendingComposerQuote(channelId);
  if (legacyPending && !hasSameConversationQuoteRef(draft)) {
    rememberComposerQuoteMeta(legacyPending);
    const inserted = insertQuoteAtCursor(createTextOnlyBlocks(draft), legacyPending, { offset: 0 });
    clearPendingComposerQuote(channelId);
    return inserted.blocks;
  }
  return parseDraftToComposerBlocks(draft, (refId, excerpt) =>
    resolveQuoteMetaForDraft(channelId, refId, excerpt, fallbackAuthor),
  );
}

export function useComposerQuoteController({
  channelId,
  onSendOverride,
  content,
  contentRef,
  fieldRef,
  onBindTextarea,
  onCommitSerialized,
  setContent,
  formatMessage,
}: UseComposerQuoteControllerOptions): ComposerQuoteController {
  const enabled = !onSendOverride;
  const fallbackAuthor = formatMessage({ id: "message.author.userFallback" });

  const [state, setState] = useState<QuoteBlocksState>(() => {
    const initial = parseDraftBlocks(content, channelId, enabled, fallbackAuthor);
    return {
      channelId,
      enabled,
      lastSerialized: content,
      blocks: initial,
      activeTextBlockId: defaultActiveTextBlockId(initial),
    };
  });

  // External draft transitions (channel switch, pending-thread adoption, failed
  // send rollback, or async feature-flag enablement) are derived synchronously
  // without effect-driven setState or render-time ref writes. On the 0-quote
  // plain-text hot path, `hasSameConversationQuoteRef` short-circuits in O(1).
  const stateMatchesCurrent =
    state.channelId === channelId
    && state.enabled === enabled
    && (
      state.lastSerialized === content
      || (!enabled && countComposerQuotes(state.blocks) === 0)
      || (countComposerQuotes(state.blocks) === 0 && !hasSameConversationQuoteRef(content))
    );

  const derivedState = useMemo(() => {
    if (stateMatchesCurrent) return null;
    const parsed = parseDraftBlocks(content, channelId, enabled, fallbackAuthor);
    return {
      blocks: parsed,
      activeTextBlockId: defaultActiveTextBlockId(parsed),
    };
  }, [channelId, content, enabled, fallbackAuthor, stateMatchesCurrent]);

  const effectiveBlocks = derivedState ? derivedState.blocks : state.blocks;
  const effectiveActiveTextBlockId = derivedState
    ? derivedState.activeTextBlockId
    : (state.blocks.some((b) => b.kind === "text" && b.id === state.activeTextBlockId)
        ? state.activeTextBlockId
        : defaultActiveTextBlockId(state.blocks));

  const blocksRef = useRef<ComposerBlock[]>(effectiveBlocks);
  const activeTextBlockIdRef = useRef<string>(effectiveActiveTextBlockId);
  const channelIdRef = useRef(channelId);
  const enabledRef = useRef(enabled);
  useLayoutEffect(() => {
    blocksRef.current = effectiveBlocks;
    activeTextBlockIdRef.current = effectiveActiveTextBlockId;
    channelIdRef.current = channelId;
    enabledRef.current = enabled;
  }, [channelId, effectiveActiveTextBlockId, effectiveBlocks, enabled]);

  const caretByBlockIdRef = useRef<Record<string, number>>({});
  const textElementsRef = useRef<Map<string, HTMLTextAreaElement>>(new Map());
  const [armedDeleteQuoteId, setArmedDeleteQuoteId] = useState<string | null>(null);
  const [duplicateFlashBlockId, setDuplicateFlashBlockId] = useState<string | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
  }, []);

  const quoteCount = enabled ? countComposerQuotes(effectiveBlocks) : 0;
  const isSegmented = quoteCount > 0;

  const focusBlockDeferred = useCallback(
    (blockId: string, offset: number) => {
      activeTextBlockIdRef.current = blockId;
      setState((prev) => ({ ...prev, activeTextBlockId: blockId }));
      caretByBlockIdRef.current[blockId] = offset;
      setTimeout(() => {
        const el = textElementsRef.current.get(blockId);
        if (el) onBindTextarea(el);
        const input = el ? textareaComposerField(el) : fieldRef.current;
        if (!input) return;
        input.focus({ preventScroll: true });
        const clamped = Math.max(0, Math.min(offset, input.getValue().length));
        input.setSelection({ start: clamped, end: clamped });
      }, 0);
    },
    [fieldRef, onBindTextarea],
  );

  const commitBlocks = useCallback(
    (nextBlocks: ComposerBlock[], preferredActiveId?: string) => {
      const nextCount = countComposerQuotes(nextBlocks);
      const serialized = nextCount > 0
        ? serializeComposerBlocks(nextBlocks)
        : (nextBlocks.find((b): b is ComposerTextBlock => b.kind === "text")?.text ?? "");
      const nextActiveId = preferredActiveId
        ?? (nextBlocks.some((b) => b.kind === "text" && b.id === activeTextBlockIdRef.current)
          ? activeTextBlockIdRef.current
          : defaultActiveTextBlockId(nextBlocks));
      blocksRef.current = nextBlocks;
      activeTextBlockIdRef.current = nextActiveId;
      setState({
        channelId: channelIdRef.current,
        enabled: enabledRef.current,
        lastSerialized: serialized,
        blocks: nextBlocks,
        activeTextBlockId: nextActiveId,
      });
      onCommitSerialized(serialized);
    },
    [onCommitSerialized],
  );

  const resetBlocks = useCallback(() => {
    const empty = createTextOnlyBlocks("");
    const id = empty[0]!.id;
    blocksRef.current = empty;
    activeTextBlockIdRef.current = id;
    caretByBlockIdRef.current = {};
    setArmedDeleteQuoteId(null);
    setState({
      channelId: channelIdRef.current,
      enabled: enabledRef.current,
      lastSerialized: "",
      blocks: empty,
      activeTextBlockId: id,
    });
  }, []);

  const registerTextBlockElement = useCallback(
    (blockId: string, el: HTMLTextAreaElement | null) => {
      if (el) {
        textElementsRef.current.set(blockId, el);
        if (blockId === activeTextBlockIdRef.current || !fieldRef.current) {
          onBindTextarea(el);
        }
      } else {
        textElementsRef.current.delete(blockId);
      }
    },
    [fieldRef, onBindTextarea],
  );

  const handleTextBlockFocus = useCallback(
    (blockId: string, el: HTMLTextAreaElement) => {
      onBindTextarea(el);
      activeTextBlockIdRef.current = blockId;
      setState((prev) => (prev.activeTextBlockId === blockId ? prev : { ...prev, activeTextBlockId: blockId }));
      caretByBlockIdRef.current[blockId] = el.selectionStart ?? el.value.length;
      setArmedDeleteQuoteId(null);
    },
    [onBindTextarea],
  );

  const handleTextBlockSelect = useCallback(
    (blockId: string, offset: number, el: HTMLTextAreaElement) => {
      onBindTextarea(el);
      caretByBlockIdRef.current[blockId] = offset;
    },
    [onBindTextarea],
  );

  const handleTextBlockBlur = useCallback(
    (blockId: string) => {
      setArmedDeleteQuoteId(null);
      const collapsed = collapseEmptyExplicitGap(blocksRef.current, blockId);
      if (collapsed.length !== blocksRef.current.length) {
        commitBlocks(collapsed);
      }
    },
    [commitBlocks],
  );

  const handleTextBlockChange = useCallback(
    (
      blockId: string,
      value: string,
      cursorPos: number,
      el: HTMLTextAreaElement,
      onActiveTextChange: (value: string, cursorPos: number, el: HTMLTextAreaElement) => void,
    ) => {
      onBindTextarea(el);
      activeTextBlockIdRef.current = blockId;
      caretByBlockIdRef.current[blockId] = cursorPos;
      setArmedDeleteQuoteId(null);
      const next = updateTextBlock(blocksRef.current, blockId, value);
      commitBlocks(next, blockId);
      onActiveTextChange(value, cursorPos, el);
    },
    [commitBlocks, onBindTextarea],
  );

  const replaceActiveTextBlock = useCallback(
    (nextText: string, nextCursor?: number) => {
      if (!isSegmented) {
        onCommitSerialized(nextText);
        return;
      }
      const blockId = activeTextBlockIdRef.current;
      const next = updateTextBlock(blocksRef.current, blockId, nextText);
      commitBlocks(next, blockId);
      const el = textElementsRef.current.get(blockId);
      if (el) {
        el.value = nextText;
        if (typeof nextCursor === "number") {
          el.setSelectionRange(nextCursor, nextCursor);
          caretByBlockIdRef.current[blockId] = nextCursor;
        }
      }
    },
    [commitBlocks, isSegmented, onCommitSerialized],
  );

  const getActiveTextValue = useCallback(() => {
    if (!isSegmented) return contentRef.current;
    const active = blocksRef.current.find(
      (b): b is ComposerTextBlock => b.kind === "text" && b.id === activeTextBlockIdRef.current,
    );
    return active?.text ?? "";
  }, [contentRef, isSegmented]);

  const handleRemoveQuote = useCallback(
    (quoteBlockId: string) => {
      setArmedDeleteQuoteId(null);
      const { blocks: next, focusBlockId, focusOffset } = removeQuoteBlock(blocksRef.current, quoteBlockId);
      commitBlocks(next, focusBlockId);
      focusBlockDeferred(focusBlockId, focusOffset);
    },
    [commitBlocks, focusBlockDeferred],
  );

  const handleInsertGapBefore = useCallback(
    (quoteIndex: number) => {
      setArmedDeleteQuoteId(null);
      const { blocks: next, focusBlockId } = insertTextGapBeforeIndex(blocksRef.current, quoteIndex);
      commitBlocks(next, focusBlockId);
      focusBlockDeferred(focusBlockId, 0);
    },
    [commitBlocks, focusBlockDeferred],
  );

  const handleInsertGapAfterQuote = useCallback(
    (quoteBlockId: string) => {
      setArmedDeleteQuoteId(null);
      const { blocks: next, focusBlockId } = insertTextGapAfterQuote(blocksRef.current, quoteBlockId);
      commitBlocks(next, focusBlockId);
      focusBlockDeferred(focusBlockId, 0);
    },
    [commitBlocks, focusBlockDeferred],
  );

  const handleRemoveEmptyTextBlock = useCallback(
    (textBlockId: string) => {
      setArmedDeleteQuoteId(null);
      const { blocks: next, focusBlockId, focusOffset } = removeEmptyTextBlock(blocksRef.current, textBlockId);
      commitBlocks(next, focusBlockId);
      focusBlockDeferred(focusBlockId, focusOffset);
    },
    [commitBlocks, focusBlockDeferred],
  );

  const handleTextBlockKeyDown = useCallback(
    (
      _blockId: string,
      blockIndex: number,
      e: KeyboardEvent<HTMLTextAreaElement>,
      fallbackKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void,
    ) => {
      const el = e.currentTarget;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      const currentBlocks = blocksRef.current;

      // Backspace at caret 0:
      // 1) In an empty non-trailing interleaved/intro text row: collapse ONLY the
      //    empty row itself and move focus to the adjacent text row (never delete
      //    the quote strip above it).
      // 2) Otherwise (bottom input or non-empty row at caret 0 directly below a
      //    quote strip): two-step Backspace arms then removes the quote strip.
      if (
        e.key === "Backspace"
        && !e.nativeEvent.isComposing
        && !e.metaKey
        && !e.ctrlKey
        && !e.altKey
        && start === 0
        && end === 0
      ) {
        const curBlock = currentBlocks[blockIndex];
        if (curBlock?.kind === "text" && curBlock.text.length === 0 && blockIndex < currentBlocks.length - 1) {
          e.preventDefault();
          handleRemoveEmptyTextBlock(curBlock.id);
          return;
        }
        const prevBlock = currentBlocks[blockIndex - 1];
        if (prevBlock?.kind === "quote") {
          e.preventDefault();
          if (armedDeleteQuoteId === prevBlock.id) {
            handleRemoveQuote(prevBlock.id);
          } else {
            setArmedDeleteQuoteId(prevBlock.id);
          }
          return;
        }
      }

      if (armedDeleteQuoteId && e.key !== "Backspace") {
        setArmedDeleteQuoteId(null);
      }

      // Cross-block ArrowUp at caret 0 -> focus previous text block at end, or
      // seamlessly open an intro row above the 1st quote when none exists yet.
      if (e.key === "ArrowUp" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && start === 0 && end === 0) {
        for (let i = blockIndex - 1; i >= 0; i -= 1) {
          const candidate = currentBlocks[i];
          if (candidate?.kind === "text") {
            e.preventDefault();
            focusBlockDeferred(candidate.id, candidate.text.length);
            return;
          }
        }
        if (blockIndex > 0 && currentBlocks[0]?.kind === "quote") {
          e.preventDefault();
          handleInsertGapBefore(0);
          return;
        }
      }

      // Cross-block ArrowDown at end -> focus next text block at 0.
      if (
        e.key === "ArrowDown"
        && !e.shiftKey
        && !e.altKey
        && !e.metaKey
        && !e.ctrlKey
        && start === el.value.length
        && end === el.value.length
      ) {
        for (let i = blockIndex + 1; i < currentBlocks.length; i += 1) {
          const candidate = currentBlocks[i];
          if (candidate?.kind === "text") {
            e.preventDefault();
            focusBlockDeferred(candidate.id, 0);
            return;
          }
        }
      }

      fallbackKeyDown(e);
    },
    [armedDeleteQuoteId, focusBlockDeferred, handleInsertGapBefore, handleRemoveEmptyTextBlock, handleRemoveQuote],
  );

  const handleSelectedTextQuoteEvent = useCallback(
    (e: Event) => {
      const detail = (e as CustomEvent<SelectedTextQuoteDetail>).detail;
      if (!detail || detail.channelId !== channelId) return;

      // Focus synchronously inside the tap gesture so iOS raises the soft keyboard.
      const current = fieldRef.current;
      const liveValue = current ? current.getValue() : contentRef.current;
      const liveOffset = current ? current.getSelection().start : liveValue.length;
      if (current && !current.hasFocus()) current.focus();

      const pending: PendingComposerQuote | null = enabled
        ? buildPendingQuoteFromEvent(detail, formatMessage({ id: "message.author.userFallback" }))
        : null;

      if (!pending) {
        if (detail.quote) {
          setContent((prev) => appendQuoteToComposer(prev, detail.quote));
          setTimeout(() => {
            const input = fieldRef.current;
            if (input) {
              input.focus({ preventScroll: true });
              const end = input.getValue().length;
              input.setSelection({ start: end, end });
            }
          }, 0);
        }
        return;
      }

      rememberComposerQuoteMeta(pending);
      const alreadySegmented = countComposerQuotes(blocksRef.current) > 0;
      const baseBlocks = alreadySegmented
        ? blocksRef.current
        : createTextOnlyBlocks(liveValue);
      const targetBlockId = alreadySegmented
        ? activeTextBlockIdRef.current
        : baseBlocks[0]!.id;
      const targetOffset = alreadySegmented
        ? (caretByBlockIdRef.current[targetBlockId] ?? liveOffset)
        : liveOffset;

      const res = insertQuoteAtCursor(baseBlocks, pending, {
        blockId: targetBlockId,
        offset: targetOffset,
      });

      if (res.status === "duplicate") {
        setDuplicateFlashBlockId(res.duplicateBlockId);
        if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
        flashTimerRef.current = setTimeout(() => setDuplicateFlashBlockId(null), 1200);
        showToast({
          title: formatMessage({ id: "message.quoteReply.duplicateQuote" }),
          type: "info",
        });
        return;
      }
      if (res.status === "limit") {
        showToast({
          title: formatMessage(
            { id: "message.quoteReply.quoteLimitReached" },
            { max: MAX_INLINE_QUOTES_PER_MESSAGE },
          ),
          type: "warning",
        });
        return;
      }

      setArmedDeleteQuoteId(null);
      commitBlocks(res.blocks, res.focusBlockId);
      focusBlockDeferred(res.focusBlockId, res.focusOffset);
    },
    [channelId, commitBlocks, contentRef, enabled, focusBlockDeferred, formatMessage, fieldRef, setContent],
  );

  // Listen for whole-message Quote and text-selection Quote events for this composer.
  useEffect(() => {
    window.addEventListener(SELECTED_TEXT_QUOTE_EVENT, handleSelectedTextQuoteEvent);
    return () => window.removeEventListener(SELECTED_TEXT_QUOTE_EVENT, handleSelectedTextQuoteEvent);
  }, [handleSelectedTextQuoteEvent]);

  const buildSendPayload = useCallback(
    (fallbackAttachmentsBody: string, hasFiles: boolean) => {
      const current = blocksRef.current.map((b) => {
        if (b.kind !== "text") return b;
        const el = textElementsRef.current.get(b.id);
        return el && el.value !== b.text ? { ...b, text: el.value } : b;
      });
      const count = enabled ? countComposerQuotes(current) : 0;
      if (count === 0) {
        const rawText = contentRef.current;
        const hasReply = rawText.trim().length > 0;
        const messageContent = hasReply ? rawText : (hasFiles ? fallbackAttachmentsBody : "");
        return {
          hasReplyText: hasReply,
          serializedDraft: rawText,
          messageContent,
          optimisticResolvedQuotes: undefined,
        };
      }
      const hasReply = hasComposerReplyText(current);
      const serialized = serializeComposerBlocks(current);
      const messageContent = hasReply
        ? serialized
        : hasFiles
          ? `${serialized}\n\n${fallbackAttachmentsBody}`
          : serialized;
      return {
        hasReplyText: hasReply,
        serializedDraft: serialized,
        messageContent,
        optimisticResolvedQuotes: buildOptimisticResolvedQuotesFromBlocks(current),
      };
    },
    [contentRef, enabled],
  );

  return {
    blocks: effectiveBlocks,
    quoteCount,
    isSegmented,
    activeTextBlockId: effectiveActiveTextBlockId,
    armedDeleteQuoteId,
    duplicateFlashBlockId,
    hasReplyText: isSegmented ? hasComposerReplyText(effectiveBlocks) : content.trim().length > 0,
    resetBlocks,
    replaceActiveTextBlock,
    getActiveTextValue,
    buildSendPayload,
    registerTextBlockElement,
    handleTextBlockChange,
    handleTextBlockFocus,
    handleTextBlockSelect,
    handleTextBlockBlur,
    handleTextBlockKeyDown,
    handleRemoveQuote,
    handleInsertGapAfterQuote,
  };
}
