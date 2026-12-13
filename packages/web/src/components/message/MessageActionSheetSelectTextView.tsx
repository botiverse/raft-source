import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FocusEvent } from "react";
import { stripQuoteReplyRefsForPreview } from "@botiverse/raft-shared";
import { ArrowLeft, Check, Copy, TextQuote } from "lucide-react";
import { useIntl } from "react-intl";
import {
  Button,
  DrawerActions,
  DrawerBody,
  DrawerClose,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  MessageItemHeader,
  MessageItemSender,
  MessageItemTime,
  ScrollArea,
  ScrollAreaTextarea,
  Text,
} from "@botiverse/raft-ui";
import CopyButton from "../ui/CopyButton";
import { emitSelectedTextQuote } from "./selectedTextQuote";
import { selectedTextInTextarea } from "./messageActionSheetModel";
import type { MessageActionSheetSelectTextProps } from "./messageActionSheetModel";
import { hasTouchToSearch } from "./touchToSearch";

const PRESS_CLICK_WINDOW_MS = 1000;
/** Grace window after an in-footer pointerup for mobile synthetic click / Blink GestureTap to arrive. */
const FOOTER_TAP_CLICK_GRACE_MS = 350;

/** The locked field's guard: every edit (paste, cut, drop, undo, typing) is cancelled before it lands. */
function blockEdits(field: HTMLTextAreaElement) {
  const cancel = (event: Event) => event.preventDefault();
  field.addEventListener("beforeinput", cancel);
  return () => field.removeEventListener("beforeinput", cancel);
}

/** `field-sizing: content` where supported (Chrome 123+); elsewhere fit to the text by hand. */
function fitToText(field: HTMLTextAreaElement | null) {
  if (!field || (typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content"))) return;
  field.style.height = "auto";
  if (field.scrollHeight > 0) field.style.height = `${field.scrollHeight}px`;
}

/** Controlled textarea value: any non-cancelable IME edit is reverted. */
function keepText() {}

/**
 * In-sheet "Select text" subview inside `MessageActionSheet` (#proj-frontend:#117).
 * Enters with nothing selected and keeps Copy/Quote disabled until the reader
 * highlights a passage — zero overlap with whole-message Copy Markdown / Quote
 * on the root Actions view.
 */
export function MessageActionSheetSelectTextView({
  senderName,
  time,
  markdown,
  quoteChannelId,
  canQuote,
  messageId,
  senderType,
  createdAt,
  showBack,
  onBack,
  onQuoted,
  onClose,
}: MessageActionSheetSelectTextProps) {
  const { formatMessage } = useIntl();
  const hintId = useId();
  const textRef = useRef<HTMLTextAreaElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const pressSelectionRef = useRef<{ text: string; at: number } | null>(null);
  const footerPressActiveRef = useRef(false);
  const quotedOnceRef = useRef(false);
  const [selectedText, setSelectedText] = useState("");
  const lockedEditable = hasTouchToSearch(typeof navigator === "undefined" ? undefined : navigator);

  const displayText = useMemo(() => stripQuoteReplyRefsForPreview(markdown), [markdown]);

  const attachText = useCallback((field: HTMLTextAreaElement | null) => {
    if (!field) return;
    textRef.current = field;
    const unblock = lockedEditable ? blockEdits(field) : undefined;
    // Re-fit after mount layout and on container resize (browsers without `field-sizing: content`
    // such as Safari < 26 and Firefox can read `scrollHeight === 0` mid-mount).
    fitToText(field);
    const rafId = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(() => fitToText(field))
      : null;
    const resizeObserver = typeof ResizeObserver === "function"
      ? new ResizeObserver(() => fitToText(field))
      : null;
    resizeObserver?.observe(field);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      unblock?.();
      textRef.current = null;
    };
  }, [lockedEditable]);

  useLayoutEffect(() => {
    fitToText(textRef.current);
  }, [displayText]);

  const syncSelectionFromField = useCallback(() => {
    if (footerPressActiveRef.current) return;
    const field = textRef.current;
    if (!field) return;
    setSelectedText(selectedTextInTextarea(field));
  }, []);

  const handleTextareaBlur = useCallback((event: FocusEvent<HTMLTextAreaElement>) => {
    // Tapping Copy / Quote or Tabbing into the footer blurs the textarea before
    // activation; preserve the selection so neither touch taps nor keyboard Tab
    // disable the footer buttons. Tapping outside clears the count and state.
    if (footerPressActiveRef.current) return;
    const next = event.relatedTarget;
    if (next && footerRef.current?.contains(next as Node)) return;
    setSelectedText("");
  }, []);

  useEffect(() => {
    const doc = textRef.current?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    if (!doc) return;
    const handleSelectionChange = () => {
      if (footerPressActiveRef.current) return;
      const field = textRef.current;
      if (!field || doc.activeElement !== field) return;
      setSelectedText(selectedTextInTextarea(field));
    };
    doc.addEventListener("selectionchange", handleSelectionChange);
    return () => doc.removeEventListener("selectionchange", handleSelectionChange);
  }, []);

  const syncSelectedTextFromLiveField = useCallback(() => {
    const field = textRef.current;
    if (!field || field.ownerDocument.activeElement !== field) {
      setSelectedText("");
    } else {
      setSelectedText(selectedTextInTextarea(field));
    }
  }, []);

  // Release the footer-press guard if the finger cancels or lifts off the button
  // without producing a click, syncing UI state back to the live textarea selection.
  // An in-footer pointerup waits a short grace window so mobile synthetic click /
  // Blink GestureTap arriving in a later task still runs before the button disables;
  // pointercancel or an outside-footer pointerup releases immediately.
  useEffect(() => {
    const win = textRef.current?.ownerDocument.defaultView ?? (typeof window !== "undefined" ? window : null);
    if (!win) return;
    let releaseTimer: number | null = null;
    const syncAfterPress = () => {
      releaseTimer = null;
      footerPressActiveRef.current = false;
      syncSelectedTextFromLiveField();
    };
    const handlePointerUp = (event: PointerEvent) => {
      if (!footerPressActiveRef.current) return;
      if (releaseTimer !== null) win.clearTimeout(releaseTimer);
      const target = event.target as Node | null;
      if (target && footerRef.current?.contains(target)) {
        releaseTimer = win.setTimeout(syncAfterPress, FOOTER_TAP_CLICK_GRACE_MS);
      } else {
        syncAfterPress();
      }
    };
    const handlePointerCancel = () => {
      if (!footerPressActiveRef.current) return;
      if (releaseTimer !== null) win.clearTimeout(releaseTimer);
      syncAfterPress();
    };
    win.addEventListener("pointerup", handlePointerUp);
    win.addEventListener("pointercancel", handlePointerCancel);
    return () => {
      if (releaseTimer !== null) win.clearTimeout(releaseTimer);
      win.removeEventListener("pointerup", handlePointerUp);
      win.removeEventListener("pointercancel", handlePointerCancel);
    };
  }, [syncSelectedTextFromLiveField]);

  const handleFooterPointerDown = useCallback(() => {
    footerPressActiveRef.current = true;
    const live = selectedTextInTextarea(textRef.current) || selectedText;
    pressSelectionRef.current = { text: live, at: Date.now() };
  }, [selectedText]);

  const takeSelection = useCallback(() => {
    footerPressActiveRef.current = false;
    const press = pressSelectionRef.current;
    pressSelectionRef.current = null;
    if (press && Date.now() - press.at < PRESS_CLICK_WINDOW_MS && press.text) return press.text;
    return selectedTextInTextarea(textRef.current) || selectedText;
  }, [selectedText]);

  const copySource = useCallback(() => {
    const selection = takeSelection();
    // Re-sync immediately after consuming a touch tap so blurred/collapsed
    // selection clears `hasSelection` while `"Copied"` feedback stays crisp.
    syncSelectedTextFromLiveField();
    return selection;
  }, [syncSelectedTextFromLiveField, takeSelection]);

  const handleQuote = useCallback(() => {
    if (!canQuote || quotedOnceRef.current) return;
    const selection = takeSelection();
    if (!selection) return;
    const quoted = emitSelectedTextQuote(
      quoteChannelId,
      selection,
      messageId
        ? {
            messageId,
            authorName: senderName,
            authorType: senderType,
            createdAt,
            isPartial: true,
          }
        : undefined,
    );
    quotedOnceRef.current = true;
    if (quoted) onQuoted();
    onClose();
  }, [canQuote, createdAt, messageId, onClose, onQuoted, quoteChannelId, senderName, senderType, takeSelection]);

  const hasSelection = selectedText.length > 0;

  return (
    <>
      <DrawerHeader className="border-b border-line-seam pb-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1">
            {showBack ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                className="-my-2 -ml-2 shrink-0"
                onClick={onBack}
                aria-label={formatMessage({ id: "message.messageItem.sheetBack" })}
                data-testid="message-sheet-back"
              >
                <ArrowLeft aria-hidden="true" />
              </Button>
            ) : null}
            <DrawerTitle>{formatMessage({ id: "message.messageItem.selectText" })}</DrawerTitle>
          </div>
          <DrawerClose className="-my-2 shrink-0" aria-label={formatMessage({ id: "common.close" })} />
        </div>
        {/* Instruction / live selection count: body text rather than helper text (matches MessageSelectTextDrawer). */}
        <Text.Sans size="small" id={hintId}>
          {hasSelection
            ? formatMessage({ id: "message.messageItem.selectTextSelectedCount" }, { count: selectedText.length })
            : formatMessage({ id: "message.messageItem.selectTextHint" })}
        </Text.Sans>
      </DrawerHeader>
      <DrawerBody
        render={<ScrollArea tabIndex={-1} contentClassName="flex flex-col gap-1.5" />}
        className="min-h-0 flex-1"
      >
        <MessageItemHeader>
          <MessageItemSender>{senderName}</MessageItemSender>
          <MessageItemTime dateTime={createdAt}>{time}</MessageItemTime>
        </MessageItemHeader>
        <ScrollAreaTextarea
          ref={attachText}
          data-message-select-text-body="true"
          aria-label={formatMessage({ id: "message.messageItem.selectTextBody" }, { sender: senderName })}
          aria-describedby={hintId}
          readOnly={!lockedEditable}
          inputMode={lockedEditable ? "none" : undefined}
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          value={displayText}
          onChange={keepText}
          onSelect={syncSelectionFromField}
          onKeyUp={syncSelectionFromField}
          onMouseUp={syncSelectionFromField}
          onTouchEnd={syncSelectionFromField}
          onBlur={handleTextareaBlur}
          className="m-0 block min-h-32 w-full resize-none field-sizing-content rounded-control border-0 bg-transparent p-0 text-body text-foreground wrap-break-word whitespace-pre-wrap outline-none transition-shadow duration-90 ease-out select-text [-webkit-touch-callout:default] focus-visible:shadow-focus"
        />
      </DrawerBody>
      <DrawerFooter
        ref={footerRef}
        className="border-t border-line-seam pt-3"
        onPointerDownCapture={handleFooterPointerDown}
      >
        <DrawerActions className="flex-row *:flex-1">
          <CopyButton text={copySource} enabled={hasSelection} resetKey={displayText}>
            {({ copied, pending, onClick, onMouseDown }) => (
              <Button
                type="button"
                variant="outline"
                size="lg"
                disabled={pending || (!hasSelection && !copied)}
                onClick={hasSelection ? onClick : undefined}
                onMouseDown={onMouseDown}
                data-testid="message-sheet-select-copy"
              >
                {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                {formatMessage({ id: copied ? "message.selectionShortcut.copied" : "message.selectionShortcut.copy" })}
              </Button>
            )}
          </CopyButton>
          {canQuote ? (
            <Button
              type="button"
              variant="primary"
              size="lg"
              disabled={!hasSelection}
              onClick={handleQuote}
              data-testid="message-sheet-select-quote"
            >
              <TextQuote aria-hidden="true" />
              {formatMessage({ id: "message.selectionShortcut.quote" })}
            </Button>
          ) : null}
        </DrawerActions>
      </DrawerFooter>
    </>
  );
}
