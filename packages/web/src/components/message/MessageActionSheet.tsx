import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import {
  ArrowLeft,
  Bookmark,
  BookmarkMinus,
  Copy,
  Languages,
  Link,
  ListChecks,
  MessageSquareDot,
  Plus,
  RefreshCw,
  ScanText,
  SquareCheckBig,
  SquareDashedText,
  TextQuote,
  Trash2,
  Pencil,
} from "lucide-react";
import { FollowThreadIcon, ReopenTaskIcon, ThreadIcon, UnfollowThreadIcon } from "@botiverse/ricons";
import {
  Button,
  Drawer,
  DrawerBody,
  DrawerClose,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  ListRow,
  ListRowBody,
  ListRowChevron,
  ListRowDescription,
  ListRowIcon,
  ListRowTitle,
  MessageReactionQuickRow,
  Separator,
  Spinner,
} from "@botiverse/raft-ui";
import type { DrawerProps } from "@botiverse/raft-ui";
import { useViewContextMenuAction } from "../agentContextView/useViewContextMenuAction";
import { DeferredEmojiPickerPanel as EmojiPickerPanel } from "../ui/PickerPanelDeferred";
import { useOverlayLayer } from "../ui/useOverlayLayer";
import { ForwardIcon } from "./messageForwardIcon";
import { MessageActionSheetSelectTextView } from "./MessageActionSheetSelectTextView";
import {
  MESSAGE_ACTION_SHEET_CONTENT_STYLE,
  MESSAGE_ACTION_SHEET_FULL_SNAP,
  MESSAGE_ACTION_SHEET_SUBVIEW_SNAP_POINTS,
  MESSAGE_ACTION_SHEET_TAP_CONFIRM_MS,
  TOUCH_SHEET_OPEN_SHIELD_MS,
  messageActionSheetCompactSnapPoint,
  prefersReducedMotion,
  vibrateActionTap,
} from "./messageActionSheetModel";
import type {
  MessageActionSheetDetent,
  MessageActionSheetFit,
  MessageActionSheetProps,
  MessageActionSheetView,
} from "./messageActionSheetModel";
import { QuickReactionButtons } from "./QuickReactionButtons";

/**
 * The actions as laid out, from the sheet's top edge: where they end (the
 * last row, the body's bottom padding and the sheet's bottom safe-area
 * padding, since at Compact the sheet's own bottom is below the window) and
 * each row's middle (plus that safe area, so a cut there sits above the home
 * indicator). The rows keep their height when the body is cut, so this holds
 * at any detent.
 */
function measureActions(list: HTMLElement): Omit<MessageActionSheetFit, "viewportPx"> | null {
  const popup = list.closest<HTMLElement>("[data-message-action-sheet]");
  const body = list.parentElement;
  if (!popup || !body) return null;
  const top = popup.getBoundingClientRect().top - body.scrollTop;
  const bodyPad = Number.parseFloat(getComputedStyle(body).paddingBottom) || 0;
  const safeArea = Number.parseFloat(getComputedStyle(popup).paddingBottom) || 0;
  const rowMidsPx = Array.from(list.querySelectorAll<HTMLElement>("[data-slot='list-row']"), (row) => {
    const box = row.getBoundingClientRect();
    return (box.top + box.bottom) / 2 - top + safeArea;
  });
  return { contentPx: list.getBoundingClientRect().bottom - top + bodyPad + safeArea, rowMidsPx };
}

function SheetViewContextSection({
  agentId,
  pressed,
  onOpen,
}: {
  agentId: string;
  pressed: boolean;
  onOpen: () => void;
}) {
  const { formatMessage } = useIntl();
  const state = useViewContextMenuAction(agentId, onOpen);

  if (state.kind === "open") {
    return (
      <>
        <Separator className="my-1" />
        <ListRow variant="entry" action cell pressed={pressed} onClick={state.onOpen} data-testid="message-context-view-context">
          <ListRowIcon><ScanText aria-hidden="true" /></ListRowIcon>
          <ListRowBody>
            <ListRowTitle className="text-callout font-medium">
              {formatMessage({ id: "message.messageItem.viewContext" })}
            </ListRowTitle>
          </ListRowBody>
        </ListRow>
      </>
    );
  }
  if (state.kind === "retry") {
    return (
      <>
        <Separator className="my-1" />
        <ListRow variant="entry" action cell disabled={state.retrying} onClick={state.onRetry} data-testid="message-context-view-retry">
          <ListRowIcon><RefreshCw aria-hidden="true" /></ListRowIcon>
          <ListRowBody>
            <ListRowTitle className="text-callout font-medium">
              {formatMessage({ id: "message.messageItem.viewContextRetry" })}
            </ListRowTitle>
            <ListRowDescription>
              {formatMessage({ id: "message.messageItem.viewContextCheckFailed" })}
            </ListRowDescription>
          </ListRowBody>
          {state.retrying ? <Spinner size="sm" aria-hidden="true" /> : null}
        </ListRow>
      </>
    );
  }
  return null;
}

/**
 * Phone multi-snap draggable message action bottom sheet (#proj-frontend:#117).
 * Built directly on `@botiverse/raft-ui` `Drawer` with 2 detents (Compact at
 * the actions' own height, or at most 66% cut mid-row; Full `82dvh`) and same-drawer subview
 * morphing (`actions` <-> `select-text` / `emoji-picker`). A tapped row holds
 * its press for 75ms before the sheet closes (#proj-frontend:#120).
 */
export function MessageActionSheet({
  open,
  initialView,
  initialDetent = "compact",
  openedAtMs,
  onClose,
  onClosed,
  showQuickReactions,
  onQuickReact,
  onEmojiPickerOpened,
  onEmojiPicked,
  showThreadSection,
  showReplyInThread,
  onReplyInThread,
  showOwnThreadFollow,
  threadFollowed,
  onToggleOwnThreadFollow,
  enclosingThreadFollowed,
  enclosingThreadFollowDisabled,
  onToggleEnclosingThreadFollow,
  showMarkThreadUnread,
  onMarkThreadUnread,
  showTaskSection,
  linkedTaskStatus,
  onToggleTaskDone,
  onCreateTask,
  showQuote,
  onQuoteWholeMessage,
  onCopyMarkdown,
  onCopyLink,
  showForward,
  onForward,
  canSelectText,
  onSelectTextOpened,
  showSelectMessage,
  onSelectMessage,
  isSaved,
  onToggleSave,
  showManualTranslation,
  manualTranslationPending,
  onManualTranslate,
  viewContextAgentId,
  onViewContext,
  showDelete,
  onDelete,
  showEdit,
  onEdit,
  senderName,
  time,
  markdown,
  quoteChannelId,
  messageId,
  senderType,
  createdAt,
}: MessageActionSheetProps) {
  const { formatMessage } = useIntl();
  // Register as a modal shortcut layer so global shortcuts (⌘K, ⌘/) and
  // underlying Esc layers stay blocked while the sheet is open.
  useOverlayLayer(open);

  const [view, setView] = useState<MessageActionSheetView>(initialView);
  const [enteredFromActions, setEnteredFromActions] = useState(false);
  const [actionsDetent, setActionsDetent] = useState<MessageActionSheetDetent>(initialDetent);
  // The actions as measured (see `measureActions`); null until laid out.
  const [actionsFit, setActionsFit] = useState<MessageActionSheetFit | null>(null);
  // State, not a ref: the drawer portals its content in after this mounts.
  const [actionsList, setActionsList] = useState<HTMLDivElement | null>(null);
  // The action row whose tap is being confirmed: it holds its press fill
  // until the sheet closes.
  const [heldRow, setHeldRow] = useState<string | null>(null);
  const holdTimerRef = useRef<number | undefined>(undefined);
  // Suppress Base UI's return-focus restoration whenever an action hands focus
  // to another surface (composer, ThreadPanel, CreateTaskDialog, ForwardComposer,
  // AgentContextView, or multi-select mode), preventing focus theft ~240 ms later.
  const suppressReturnFocusRef = useRef(false);
  // Prevent double-firing an action row during the ~240 ms close slide-out.
  const actionCommittedRef = useRef(false);
  // Base UI invokes `onSnapPointChange(defaultSnap)` synchronously right after
  // `onOpenChange(false)` before React re-renders `open={false}`; track it
  // synchronously so dismissing from 0.72/1 doesn't snap back to 0.48 mid-exit.
  const closingRef = useRef(!open);
  const mountedClosedRef = useRef(!open);

  // If the parent closed the sheet before this lazy chunk finished resolving,
  // `<Drawer open={false}>` never emits `onOpenChangeComplete(false)`; clear
  // the parent's `"closing"` phase immediately on mount so it cannot strand.
  useEffect(() => {
    if (mountedClosedRef.current) onClosed();
  }, [onClosed]);

  // Measure before paint, so the sheet slides in to its fitted height, and
  // again whenever the rows change (View Context resolving, a label changing)
  // or the window resizes.
  useLayoutEffect(() => {
    const list = actionsList;
    if (!open || view !== "actions" || !list) return undefined;
    const measure = () => {
      const measured = measureActions(list);
      if (!measured || measured.contentPx <= 0) return;
      const next = { ...measured, viewportPx: window.innerHeight };
      setActionsFit((prev) => (
        prev
          && Math.abs(prev.contentPx - next.contentPx) < 1
          && prev.viewportPx === next.viewportPx
          && prev.rowMidsPx.length === next.rowMidsPx.length
          && prev.rowMidsPx.every((mid, index) => Math.abs(mid - next.rowMidsPx[index]!) < 1)
          ? prev
          : next
      ));
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(list);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [actionsList, open, view]);

  // A dismissal during the hold (a swipe down, the backdrop) drops the action.
  useEffect(() => {
    if (open) return undefined;
    window.clearTimeout(holdTimerRef.current);
    return undefined;
  }, [open]);
  useEffect(() => () => window.clearTimeout(holdTimerRef.current), []);

  const compactSnapPoint = messageActionSheetCompactSnapPoint(actionsFit);
  const actionsSnapPoints = useMemo(() => [compactSnapPoint, MESSAGE_ACTION_SHEET_FULL_SNAP], [compactSnapPoint]);
  const snapPoints = view === "actions" ? actionsSnapPoints : MESSAGE_ACTION_SHEET_SUBVIEW_SNAP_POINTS;
  const snapPoint = view === "actions" && actionsDetent === "compact"
    ? compactSnapPoint
    : MESSAGE_ACTION_SHEET_FULL_SNAP;

  /**
   * Run a sheet action once. A tapped row (`row`) ticks (where the browser
   * vibrates) and keeps its press fill until the sheet is gone; the action
   * waits `MESSAGE_ACTION_SHEET_TAP_CONFIRM_MS` first, so a quick tap visibly
   * lands before the sheet closes. It runs at once under reduced motion, and
   * when it puts the caret in a text field (`focusesField`): iOS raises the
   * keyboard only for a focus made during the tap itself, not from a timer.
   * A copy (`writesClipboard`) starts its write inside the tap too, since a
   * browser may refuse a clipboard write that isn't: the sheet closes itself,
   * and only that close waits out the hold.
   * The first tap wins: any other tap, on this row or another, is ignored.
   */
  const commitAction = useCallback((
    action: () => void,
    options?: {
      suppressReturnFocus?: boolean;
      closeSelf?: boolean;
      row?: string;
      focusesField?: boolean;
      writesClipboard?: boolean;
    },
  ) => {
    if (!open || actionCommittedRef.current) return;
    actionCommittedRef.current = true;
    const run = () => {
      if (options?.suppressReturnFocus) suppressReturnFocusRef.current = true;
      action();
      if (options?.closeSelf) onClose();
    };
    if (!options?.row) {
      run();
      return;
    }
    vibrateActionTap();
    setHeldRow(options.row);
    if (options.writesClipboard) {
      action();
      if (prefersReducedMotion()) onClose();
      else holdTimerRef.current = window.setTimeout(onClose, MESSAGE_ACTION_SHEET_TAP_CONFIRM_MS);
      return;
    }
    if (options.focusesField || prefersReducedMotion()) {
      run();
      return;
    }
    holdTimerRef.current = window.setTimeout(run, MESSAGE_ACTION_SHEET_TAP_CONFIRM_MS);
  }, [onClose, open]);

  const handleViewContextAction = useCallback(() => {
    commitAction(onViewContext, { suppressReturnFocus: true, row: "view-context" });
  }, [commitAction, onViewContext]);

  const handleOpenChange = useCallback<NonNullable<DrawerProps["onOpenChange"]>>((nextOpen, details) => {
    if (nextOpen) {
      closingRef.current = false;
      return;
    }
    // Ignore stray outside-press emitted immediately when lifting the finger after a 500 ms long press.
    if (details?.reason === "outside-press" && Date.now() - openedAtMs < TOUCH_SHEET_OPEN_SHIELD_MS) {
      details.cancel();
      return;
    }
    closingRef.current = true;
    onClose();
  }, [onClose, openedAtMs]);

  const handleOpenChangeComplete = useCallback((nextOpen: boolean) => {
    if (!nextOpen) onClosed();
  }, [onClosed]);

  const handleSnapPointChange = useCallback<NonNullable<DrawerProps["onSnapPointChange"]>>((next) => {
    // Ignore Base UI's synchronous close-reset snap (Compact) emitted as dismissal begins.
    if (!open || closingRef.current || view !== "actions") return;
    if (next === MESSAGE_ACTION_SHEET_FULL_SNAP) setActionsDetent("full");
    else if (next === compactSnapPoint) setActionsDetent("compact");
  }, [compactSnapPoint, open, view]);

  const openSelectTextSubview = useCallback(() => {
    if (!open || actionCommittedRef.current) return;
    // Changes the sheet in place: a tick, and no hold.
    vibrateActionTap();
    onSelectTextOpened();
    setEnteredFromActions(true);
    setView("select-text");
  }, [onSelectTextOpened, open]);

  const openEmojiPickerSubview = useCallback(() => {
    if (!open || actionCommittedRef.current) return;
    onEmojiPickerOpened();
    setEnteredFromActions(true);
    setView("emoji-picker");
  }, [onEmojiPickerOpened, open]);

  const returnToActions = useCallback(() => {
    if (!open || actionCommittedRef.current) return;
    setView("actions");
  }, [open]);

  const handleQuickEmojiClick = useCallback((event: MouseEvent<HTMLElement>) => {
    const emoji = event.currentTarget.dataset.reactionEmoji;
    if (!emoji) return;
    commitAction(() => onQuickReact(emoji), { closeSelf: true });
  }, [commitAction, onQuickReact]);

  const handleEmojiChosen = useCallback((emojiData: { emoji: string }) => {
    commitAction(() => onEmojiPicked(emojiData.emoji), { closeSelf: true });
  }, [commitAction, onEmojiPicked]);

  const handleReplyInThreadAction = useCallback(() => {
    commitAction(onReplyInThread, { suppressReturnFocus: true, row: "reply", focusesField: true });
  }, [commitAction, onReplyInThread]);

  const handleToggleOwnThreadFollowAction = useCallback(() => {
    commitAction(onToggleOwnThreadFollow, { row: "follow-thread" });
  }, [commitAction, onToggleOwnThreadFollow]);

  const handleToggleEnclosingThreadFollowAction = useCallback(() => {
    commitAction(onToggleEnclosingThreadFollow, { row: "enclosing-thread-follow" });
  }, [commitAction, onToggleEnclosingThreadFollow]);

  const handleMarkThreadUnreadAction = useCallback(() => {
    commitAction(onMarkThreadUnread, { row: "mark-thread-unread" });
  }, [commitAction, onMarkThreadUnread]);

  const handleToggleTaskDoneAction = useCallback(() => {
    commitAction(onToggleTaskDone, { row: "toggle-task" });
  }, [commitAction, onToggleTaskDone]);

  const handleCreateTaskAction = useCallback(() => {
    commitAction(onCreateTask, { suppressReturnFocus: true, row: "create-task", focusesField: true });
  }, [commitAction, onCreateTask]);

  const handleQuoteAction = useCallback(() => {
    commitAction(onQuoteWholeMessage, { suppressReturnFocus: true, closeSelf: true, row: "quote", focusesField: true });
  }, [commitAction, onQuoteWholeMessage]);

  const handleCopyMarkdownAction = useCallback(() => {
    commitAction(onCopyMarkdown, { row: "copy-markdown", writesClipboard: true });
  }, [commitAction, onCopyMarkdown]);

  const handleCopyLinkAction = useCallback(() => {
    commitAction(onCopyLink, { row: "copy-link", writesClipboard: true });
  }, [commitAction, onCopyLink]);

  const handleForwardAction = useCallback(() => {
    commitAction(onForward, { suppressReturnFocus: true, row: "forward" });
  }, [commitAction, onForward]);

  const handleSelectMessageAction = useCallback(() => {
    commitAction(onSelectMessage, { suppressReturnFocus: true, row: "select-message" });
  }, [commitAction, onSelectMessage]);

  const handleToggleSaveAction = useCallback(() => {
    commitAction(onToggleSave, { row: "save" });
  }, [commitAction, onToggleSave]);

  const handleManualTranslateAction = useCallback(() => {
    commitAction(onManualTranslate, { row: "translate" });
  }, [commitAction, onManualTranslate]);

  const handleEditAction = useCallback(() => {
    // The bottom composer becomes the edit's box and takes focus.
    commitAction(onEdit, { suppressReturnFocus: true, row: "edit", focusesField: true });
  }, [commitAction, onEdit]);

  const handleDeleteAction = useCallback(() => {
    // The confirm takes focus; nothing to hand it back to here.
    commitAction(onDelete, { suppressReturnFocus: true, row: "delete" });
  }, [commitAction, onDelete]);

  const handleSelectTextQuoted = useCallback(() => {
    suppressReturnFocusRef.current = true;
    actionCommittedRef.current = true;
  }, []);

  const finalFocus = useCallback(() => !suppressReturnFocusRef.current, []);

  return (
    <Drawer
      open={open}
      onOpenChange={handleOpenChange}
      onOpenChangeComplete={handleOpenChangeComplete}
      snapPoints={snapPoints}
      snapPoint={snapPoint}
      onSnapPointChange={handleSnapPointChange}
      swipeDirection="down"
    >
      <DrawerContent
        style={MESSAGE_ACTION_SHEET_CONTENT_STYLE}
        className={!open ? "pointer-events-none" : undefined}
        finalFocus={finalFocus}
        data-message-action-sheet="true"
        data-sheet-view={view}
        data-sheet-snap={String(snapPoint)}
        data-testid="message-action-sheet"
      >
        {view === "select-text" ? (
          <MessageActionSheetSelectTextView
            senderName={senderName}
            time={time}
            markdown={markdown}
            quoteChannelId={quoteChannelId}
            canQuote={showQuote}
            messageId={messageId}
            senderType={senderType}
            createdAt={createdAt}
            showBack={enteredFromActions}
            onBack={returnToActions}
            onQuoted={handleSelectTextQuoted}
            onClose={onClose}
          />
        ) : null}

        {view === "emoji-picker" ? (
          <>
            <DrawerHeader className="border-b border-line-seam pb-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1">
                  {enteredFromActions ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-lg"
                      className="-my-2 -ml-2 shrink-0"
                      onClick={returnToActions}
                      aria-label={formatMessage({ id: "message.messageItem.sheetBack" })}
                      data-testid="message-sheet-back"
                    >
                      <ArrowLeft aria-hidden="true" />
                    </Button>
                  ) : null}
                  <DrawerTitle>{formatMessage({ id: "message.messageItem.addReaction" })}</DrawerTitle>
                </div>
                <DrawerClose className="-my-2 shrink-0" aria-label={formatMessage({ id: "common.close" })} />
              </div>
            </DrawerHeader>
            <DrawerBody className="min-h-0 flex-1 p-0" data-testid="message-sheet-emoji-picker">
              <EmojiPickerPanel onEmojiClick={handleEmojiChosen} width="100%" height="100%" className="h-full w-full" />
            </DrawerBody>
          </>
        ) : null}

        {/* Kept mounted (hidden while in a subview) when opened on `actions` so
            `SheetViewContextSection` never double-reports `slock.context_view`
            telemetry on subview morph and actions scroll position is preserved. */}
        {initialView === "actions" ? (
          <div hidden={view !== "actions"} className={view === "actions" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
            {view === "actions" ? (
              <DrawerTitle className="sr-only">
                {formatMessage({ id: "message.messageItem.messageContextMenu" })}
              </DrawerTitle>
            ) : null}
            {showQuickReactions ? (
              <>
                <MessageReactionQuickRow
                  className="justify-between bg-transparent px-3 pt-1 pb-2"
                  data-message-affordance="reaction-quick-row"
                  data-testid="message-sheet-quick-reactions"
                >
                  <QuickReactionButtons
                    tooltips={false}
                    onReact={handleQuickEmojiClick}
                    onMore={openEmojiPickerSubview}
                  />
                </MessageReactionQuickRow>
                <Separator />
              </>
            ) : null}

            <DrawerBody className="min-h-0 flex-1 px-0 pt-1.5 pb-4" data-testid="message-sheet-actions-body">
              <div ref={setActionsList} className="flex flex-col gap-0.5" data-testid="message-sheet-actions-list">
                {showThreadSection ? (
                  <>
                    {showReplyInThread ? (
                      <ListRow variant="entry" action cell pressed={heldRow === "reply"} onClick={handleReplyInThreadAction} data-testid="message-sheet-reply">
                        <ListRowIcon><ThreadIcon aria-hidden="true" /></ListRowIcon>
                        <ListRowBody>
                          <ListRowTitle className="text-callout font-medium">
                            {formatMessage({ id: "message.messageItem.replyInThread" })}
                          </ListRowTitle>
                        </ListRowBody>
                      </ListRow>
                    ) : null}
                    {showOwnThreadFollow ? (
                      <ListRow variant="entry" action cell pressed={heldRow === "follow-thread"} onClick={handleToggleOwnThreadFollowAction} data-testid="message-sheet-follow-thread">
                        <ListRowIcon>
                          {threadFollowed ? <UnfollowThreadIcon aria-hidden="true" /> : <FollowThreadIcon aria-hidden="true" />}
                        </ListRowIcon>
                        <ListRowBody>
                          <ListRowTitle className="text-callout font-medium">
                            {formatMessage({
                              id: threadFollowed ? "message.messageItem.unfollowThread" : "message.messageItem.followThread",
                            })}
                          </ListRowTitle>
                        </ListRowBody>
                      </ListRow>
                    ) : null}
                    {enclosingThreadFollowed !== null ? (
                      <ListRow
                        variant="entry"
                        action
                        cell
                        disabled={enclosingThreadFollowDisabled}
                        pressed={heldRow === "enclosing-thread-follow"}
                        onClick={handleToggleEnclosingThreadFollowAction}
                        data-testid="message-context-thread-follow-action"
                      >
                        <ListRowIcon>
                          {enclosingThreadFollowed ? <UnfollowThreadIcon aria-hidden="true" /> : <FollowThreadIcon aria-hidden="true" />}
                        </ListRowIcon>
                        <ListRowBody>
                          <ListRowTitle className="text-callout font-medium">
                            {formatMessage({
                              id: enclosingThreadFollowed ? "message.messageItem.unfollowThread" : "message.messageItem.followThread",
                            })}
                          </ListRowTitle>
                        </ListRowBody>
                      </ListRow>
                    ) : null}
                    {showMarkThreadUnread ? (
                      <ListRow variant="entry" action cell pressed={heldRow === "mark-thread-unread"} onClick={handleMarkThreadUnreadAction} data-testid="message-context-mark-thread-unread">
                        <ListRowIcon><MessageSquareDot aria-hidden="true" /></ListRowIcon>
                        <ListRowBody>
                          <ListRowTitle className="text-callout font-medium">
                            {formatMessage({ id: "message.messageItem.markThreadAsUnread" })}
                          </ListRowTitle>
                        </ListRowBody>
                      </ListRow>
                    ) : null}
                    <Separator className="my-1" />
                  </>
                ) : null}

                {showTaskSection ? (
                  <>
                    {linkedTaskStatus !== null ? (
                      <ListRow variant="entry" action cell pressed={heldRow === "toggle-task"} onClick={handleToggleTaskDoneAction} data-testid="message-sheet-toggle-task">
                        <ListRowIcon>
                          {linkedTaskStatus === "done" ? <ReopenTaskIcon aria-hidden="true" /> : <SquareCheckBig aria-hidden="true" />}
                        </ListRowIcon>
                        <ListRowBody>
                          <ListRowTitle className="text-callout font-medium">
                            {formatMessage({
                              id: linkedTaskStatus === "done" ? "message.messageItem.reopenTask" : "message.messageItem.markAsDone",
                            })}
                          </ListRowTitle>
                        </ListRowBody>
                      </ListRow>
                    ) : (
                      <ListRow variant="entry" action cell pressed={heldRow === "create-task"} onClick={handleCreateTaskAction} data-testid="message-create-task-from-message">
                        <ListRowIcon><Plus aria-hidden="true" /></ListRowIcon>
                        <ListRowBody>
                          <ListRowTitle className="text-callout font-medium">
                            {formatMessage({ id: "message.messageItem.createTaskFromMessage" })}
                          </ListRowTitle>
                        </ListRowBody>
                      </ListRow>
                    )}
                    <Separator className="my-1" />
                  </>
                ) : null}

                {showQuote ? (
                  <ListRow variant="entry" action cell pressed={heldRow === "quote"} onClick={handleQuoteAction} data-testid="message-context-quote">
                    <ListRowIcon><TextQuote aria-hidden="true" /></ListRowIcon>
                    <ListRowBody>
                      <ListRowTitle className="text-callout font-medium">
                        {formatMessage({ id: "message.messageItem.quote" })}
                      </ListRowTitle>
                    </ListRowBody>
                  </ListRow>
                ) : null}

                <ListRow variant="entry" action cell pressed={heldRow === "copy-markdown"} onClick={handleCopyMarkdownAction} data-testid="message-sheet-copy-markdown">
                  <ListRowIcon><Copy aria-hidden="true" /></ListRowIcon>
                  <ListRowBody>
                    <ListRowTitle className="text-callout font-medium">
                      {formatMessage({ id: "message.messageItem.copyMarkdown" })}
                    </ListRowTitle>
                  </ListRowBody>
                </ListRow>

                <ListRow variant="entry" action cell pressed={heldRow === "copy-link"} onClick={handleCopyLinkAction} data-testid="message-sheet-copy-link">
                  <ListRowIcon><Link aria-hidden="true" /></ListRowIcon>
                  <ListRowBody>
                    <ListRowTitle className="text-callout font-medium">
                      {formatMessage({ id: "message.messageItem.copyLink" })}
                    </ListRowTitle>
                  </ListRowBody>
                </ListRow>

                {showForward ? (
                  <ListRow variant="entry" action cell pressed={heldRow === "forward"} onClick={handleForwardAction} data-testid="message-context-forward">
                    <ListRowIcon><ForwardIcon aria-hidden="true" /></ListRowIcon>
                    <ListRowBody>
                      <ListRowTitle className="text-callout font-medium">
                        {formatMessage({ id: "message.messageItem.forward" })}
                      </ListRowTitle>
                    </ListRowBody>
                  </ListRow>
                ) : null}

                {canSelectText ? (
                  <ListRow variant="entry" action cell onClick={openSelectTextSubview} data-testid="message-sheet-select-text">
                    <ListRowIcon><SquareDashedText aria-hidden="true" /></ListRowIcon>
                    <ListRowBody>
                      <ListRowTitle className="text-callout font-medium">
                        {formatMessage({ id: "message.messageItem.selectText" })}
                      </ListRowTitle>
                    </ListRowBody>
                    <ListRowChevron />
                  </ListRow>
                ) : null}

                {showSelectMessage ? (
                  <ListRow variant="entry" action cell pressed={heldRow === "select-message"} onClick={handleSelectMessageAction} data-testid="message-sheet-select-message">
                    <ListRowIcon><ListChecks aria-hidden="true" /></ListRowIcon>
                    <ListRowBody>
                      <ListRowTitle className="text-callout font-medium">
                        {formatMessage({ id: "message.messageItem.selectMessage" })}
                      </ListRowTitle>
                    </ListRowBody>
                  </ListRow>
                ) : null}

                <Separator className="my-1" />

                <ListRow variant="entry" action cell pressed={heldRow === "save"} onClick={handleToggleSaveAction} data-testid="message-sheet-save">
                  <ListRowIcon>
                    {isSaved ? <BookmarkMinus aria-hidden="true" /> : <Bookmark aria-hidden="true" />}
                  </ListRowIcon>
                  <ListRowBody>
                    <ListRowTitle className="text-callout font-medium">
                      {formatMessage({ id: isSaved ? "message.messageItem.removeFromSaved" : "message.messageItem.saveMessage" })}
                    </ListRowTitle>
                  </ListRowBody>
                </ListRow>

                {showManualTranslation ? (
                  <ListRow
                    variant="entry"
                    action
                    cell
                    disabled={manualTranslationPending}
                    pressed={heldRow === "translate"}
                    onClick={handleManualTranslateAction}
                    data-testid={messageId ? `message-translate-menu-item-${messageId}` : "message-sheet-translate"}
                  >
                    <ListRowIcon><Languages aria-hidden="true" /></ListRowIcon>
                    <ListRowBody>
                      <ListRowTitle className="text-callout font-medium">
                        {formatMessage({
                          id: manualTranslationPending
                            ? "message.messageItem.translating"
                            : "message.messageItem.translate",
                        })}
                      </ListRowTitle>
                    </ListRowBody>
                  </ListRow>
                ) : null}

                {showDelete ? (
                  <>
                    <Separator className="my-1" />
                    {showEdit ? (
                      <ListRow variant="entry" action cell pressed={heldRow === "edit"} onClick={handleEditAction} data-testid="message-sheet-edit">
                        <ListRowIcon><Pencil aria-hidden="true" /></ListRowIcon>
                        <ListRowBody>
                          <ListRowTitle className="text-callout font-medium">
                            {formatMessage({ id: "message.messageItem.editMessage" })}
                          </ListRowTitle>
                        </ListRowBody>
                      </ListRow>
                    ) : null}
                    <ListRow variant="entry" action cell pressed={heldRow === "delete"} onClick={handleDeleteAction} data-testid="message-sheet-delete">
                      <ListRowIcon><Trash2 aria-hidden="true" /></ListRowIcon>
                      <ListRowBody>
                        <ListRowTitle className="text-callout font-medium">
                          {formatMessage({ id: "message.messageItem.deleteMessage" })}
                        </ListRowTitle>
                      </ListRowBody>
                    </ListRow>
                  </>
                ) : null}

                {viewContextAgentId ? (
                  <SheetViewContextSection
                    agentId={viewContextAgentId}
                    pressed={heldRow === "view-context"}
                    onOpen={handleViewContextAction}
                  />
                ) : null}
              </div>
            </DrawerBody>
          </div>
        ) : null}
      </DrawerContent>
    </Drawer>
  );
}
