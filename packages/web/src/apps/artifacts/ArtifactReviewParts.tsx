import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
// oxlint-disable-next-line react-doctor/no-flush-sync -- Edit draws and focuses its box within the tap: iOS Safari opens the keyboard only for a focus made during the tap event itself (focus plan rule 5 decision).
import { flushSync } from "react-dom";
import { useIntl } from "react-intl";
import { useShortcut } from "../../features/shortcuts";
import { EllipsisVertical, Pencil, Redo2, SquareDashedMousePointer, Trash2, Undo2 } from "lucide-react";
import {
  Badge,
  Banner,
  BannerDescription,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  PanelToggleAction,
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
  Separator,
  Text,
  BannerTitle,
  helperText,
} from "@botiverse/raft-ui";
import { CommentIcon } from "@botiverse/ricons";
import { CommentCard, CommentCardMeta, PopoverBody } from "@botiverse/raft-ui/wip";

import Tooltip from "../../components/ui/Tooltip";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { useArtifactPhoneLayout } from "./artifactPhoneLayout";
import { focusLost } from "../../utils/focusGuard";
import { requestFocus } from "../../utils/focusRequest";
import { animationFramesOf, isElementNode, useOwnerDocument } from "../../utils/ownerDocument";
import { DraftPlace } from "./ArtifactActorParts";
import { ArtifactCardShell } from "./ArtifactCardShell";
import { ArtifactCommentText } from "./ArtifactCommentText";
import { ArtifactCommentGallery } from "./ArtifactCommentGallery";
import { commentCount, useArtifactComments } from "./ArtifactCommentsContext";
import { draftExcerpt, useDeleteDraft } from "./artifactDraftDelete";
import { trackArtifactViewerAction } from "./artifactAnalytics";
import ArtifactCommentBox from "./ArtifactCommentBox";
import { ArtifactDismissableBox } from "./ArtifactDismissableBox";
import type { ArtifactCommentBoxBatch } from "./ArtifactCommentBox";
import { useCommentWritesOnArtifact } from "./artifactCommentWrites";
import { TOUCH_QUERY, useArtifactReview } from "./ArtifactReviewContext";
import type { ArtifactDraftView } from "./ArtifactReviewContext";
import { ArtifactReviewSheet } from "./ArtifactReviewPanel";
import { useArmed } from "./useArmed";
import { useDismissable } from "./useArtifactDismiss";
import { useCloseOnExternalLeave } from "./useCloseOnExternalLeave";
import { draftViewSurface } from "./artifactDismissSurfaces";
import { anchorAt } from "./ArtifactCommentBubble";
import { draftDaysLeft, draftExpiresSoon, draftReason } from "./artifactReviewDrafts";
import { SelectionBox } from "./ArtifactSelectionComposer";
import { DRAFT_LINE_END_BUTTON } from "./artifactCommentLineButton";

/** A draft's text holds block Markdown (ArtifactCommentText): a div, never Text's p. */
const DRAFT_BODY_ELEMENT = <div />;

/** A field whose own undo ⌘Z is: the drafts' undo / redo leave it alone. */
const FIELD_SELECTOR = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

/**
 * The header's comment-mode controls, by what the page shown can do (#proj-workspace:#323; the fixed sets of the
 * one-line head, M3):
 *
 * - A page with blocks to pick (an HTML page): the Comment toggle, which enters and leaves comment mode, pressed there
 *   and in C, drawn with the drafts bar's Pick Element icon (it says what it does: point at a thing on the page), then
 *   the Comments toggle (CommentsToggle), which shows and hides the comment list in any state (co-design S8).
 * - A page with none (Markdown, a PDF, a file Raft draws: its text is selected to comment either way): the Comments
 *   toggle alone; pressed, it opens the list with its box focused, for a comment on the whole Artifact
 *   (useCommentWritesOnArtifact). While comment mode or C is on (from an HTML page of the same set) the Comment
 *   toggle is back beside it, so comment mode can be left.
 *
 * The list is shown and hidden only here, never from its own head: the toggle stays where it is, open or closed.
 * Doesn't display well here is ⋯'s (ArtifactSurfaceActions), with the reader's own items.
 *
 * No drafts count and no Submit here (#proj-workspace:#148): the bar at the content's foot says how many drafts wait
 * and sends them (ArtifactReviewBar). Shown at every width: on a phone they are how comment mode is reached.
 * Drafts that didn't load say so here, with Retry (no count is better than a wrong one). A review posted brings focus
 * back to the Comment toggle (the panel that had it is gone). No how-to hint on touch (#proj-workspace:#250).
 */
export function ArtifactReviewHeaderActions() {
  const { formatMessage } = useIntl();
  const review = useArtifactReview();
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const toggleFocus = review?.toggleFocus ?? 0;
  // The frames of the window the head is drawn in: an object window's draw while the main window is hidden (#337 PR3).
  const ownDoc = useOwnerDocument();
  useEffect(() => {
    if (toggleFocus === 0) return;
    // After the frame: the comment list the review opens focuses its region when it mounts, in the same commit. The
    // send's answer: not from a text field or dialog the person went to while it was out (focus plan rule 2).
    const frames = animationFramesOf(ownDoc);
    const frame = frames.requestAnimationFrame(() => requestFocus(() => toggleRef.current, { reason: "async" }));
    return () => frames.cancelAnimationFrame(frame);
  }, [toggleFocus, ownDoc]);
  const enterCommenting = review?.enterCommenting;
  const done = review?.done;
  const toggle = useCallback((pressed: boolean) => (pressed ? enterCommenting?.() : done?.()), [enterCommenting, done]);
  const write = useCommentWritesOnArtifact();
  if (!review?.canComment) return null;
  const { status } = review;
  const label = formatMessage({ id: "artifacts.review.comment" });
  return (
    <>
      {review.draftsFailed ? (
        <Tooltip content={formatMessage({ id: "artifacts.review.draftsNotLoaded" })}>
          <Button variant="outline" size="md" className="shrink-0" onClick={review.reloadDrafts} data-testid="artifact-review-drafts-retry-header">
            {formatMessage({ id: "artifacts.review.draftsLoadFailedRetry" })}
          </Button>
        </Tooltip>
      ) : null}
      {write ? null : (
        <Tooltip content={label}>
          <PanelToggleAction
            ref={toggleRef}
            aria-label={label}
            pressed={status !== "browsing"}
            onPressedChange={toggle}
            data-testid="artifact-review-toggle"
          >
            <SquareDashedMousePointer />
          </PanelToggleAction>
        </Tooltip>
      )}
      <CommentsToggle write={write} buttonRef={write ? toggleRef : undefined} />
    </>
  );
}

/**
 * The header's one Comments toggle where comment mode is offered: the comment icon and the count (none at 0), named
 * as the Comments toggle is elsewhere ("Comments (3)", "Comments" at 0), pressed while the list is open, in the same
 * place open or closed. Pressed, it opens the list (`write`: with its foot box focused, on a page with no block to
 * pick); pressed again, it hides it, the focus staying on it.
 */
function CommentsToggle({ write, buttonRef }: { write: (() => void) | null; buttonRef?: RefObject<HTMLButtonElement | null> }) {
  const { formatMessage } = useIntl();
  const comments = useArtifactComments();
  const setPanelOpen = comments?.setPanelOpen;
  const open = comments?.panelOpen ?? false;
  const press = useCallback((pressed: boolean) => {
    if (!pressed) setPanelOpen?.(false);
    else if (write) write();
    else {
      trackArtifactViewerAction("comments_open");
      setPanelOpen?.(true);
    }
  }, [write, setPanelOpen]);
  if (!comments) return null;
  const count = commentCount(comments);
  const label = count > 0 ? formatMessage({ id: "artifacts.comments.toggle" }, { count }) : formatMessage({ id: "artifacts.comments.title" });
  return (
    <Tooltip content={label}>
      <PanelToggleAction ref={buttonRef} aria-label={label} pressed={open} onPressedChange={press} data-testid="artifact-review-comments">
        <CommentIcon />
        {count > 0 ? <CommentCountNumber count={count} /> : null}
      </PanelToggleAction>
    </Tooltip>
  );
}

/**
 * A comment count on a header control (the Comments toggle, with comment mode or without): the DS's gray number, Space Mono in `foreground-hint`, 99+ past 99. Hidden from
 * assistive tech: the control's label says the count.
 */
export function CommentCountNumber({ count }: { count: number }) {
  const { formatMessage, formatNumber } = useIntl();
  return (
    <span aria-hidden className="font-mono text-mono-meta font-normal text-foreground-hint" data-testid="artifact-comment-count">
      {count > 99 ? formatMessage({ id: "artifacts.comments.countOver" }, { count: 99 }) : formatNumber(count)}
    </span>
  );
}

/**
 * The drafts bar (#proj-workspace:#148, xxchan's final mockup), floating at the content's foot: in
 * comment mode, and whenever the person has drafts here; not otherwise (an undo still waits on
 * ⌘Z), nor in C (a refused send is open). It replaces B's dark strip and A's "You have N comments
 * not submitted" notice. In the mockup's order: Pick Element, Undo, Redo, Discard All, Send N.
 * - On an HTML page, Pick Element: pressed in comment mode, and pressing it enters or leaves comment
 *   mode, as the header's Comment button does (Esc leaves it too). A Markdown page has no toggle,
 *   so with nothing to undo or send it has no bar.
 * - Undo and Redo of the person's draft changes (artifactDraftHistory), also ⌘Z / ⇧⌘Z (Ctrl
 *   elsewhere, and Ctrl+Y) while focus isn't in a text field, whether the bar shows or not.
 * - With drafts: Discard All, confirmed in place (a popover on the button: it can't be undone), and
 *   Send N, which sends them all at once as one review, with no summary and no panel first
 *   (xxchan); outlined while a comment box is open, whose Send is the pink one then. Sent, the
 *   drafts are gone and so is comment mode; refused, the review opens on what to fix
 *   (ArtifactReviewContext `submit`).
 * raft-ui has no floating toolbar: its parts (PanelToggleAction, Separator, Button) on the DS's
 * popover surface.
 */
export function ArtifactReviewBar({ kind, hidden = false }: { kind: string; hidden?: boolean }) {
  const { formatMessage } = useIntl();
  const review = useArtifactReview();
  const comments = useArtifactComments();
  const enterCommenting = review?.enterCommenting;
  const done = review?.done;
  const pick = useCallback((pressed: boolean) => (pressed ? enterCommenting?.() : done?.()), [enterCommenting, done]);
  const submit = review?.submit;
  const send = useCallback(() => { void submit?.(); }, [submit]);
  const history = review?.history;
  const canUndo = history?.canUndo ?? false;
  const canRedo = history?.canRedo ?? false;
  const stepping = (history?.busy ?? false) || (review?.submitting ?? false);
  const undo = history?.undo;
  const redo = history?.redo;
  const doUndo = useCallback(() => { void undo?.(); }, [undo]);
  const doRedo = useCallback(() => { void redo?.(); }, [redo]);
  const draftCount = review?.draftCount ?? 0;
  const commenting = review?.status === "commenting";
  const offered = !hidden && !!review?.draftsOffered && review.status !== "reviewing";
  const shown = offered && (commenting || draftCount > 0);
  // ⌘Z / ⇧⌘Z (Ctrl+Z / Ctrl+Shift+Z, Ctrl+Y): never in a field, whose own undo it is.
  const keys = offered && (canUndo || canRedo) && !stepping;
  // Through the registry (fixed keys: the standard editing ones), heard wherever the focus is on the surface but
  // never in a field (registry textField "never"; a select or contenteditable too), whose own undo it is.
  // An element of any window (an object window's are another realm's).
  const touch = useMediaQuery(TOUCH_QUERY);
  const notInField = (event: KeyboardEvent) => !(isElementNode(event.target) && event.target.closest(FIELD_SELECTOR));
  useShortcut("undo-draft", (event) => {
    if (!canUndo || !notInField(event)) return false;
    void undo?.();
  }, { enabled: keys, ambient: true, phase: "bubble" });
  useShortcut("redo-draft", (event) => {
    if (!canRedo || !notInField(event)) return false;
    void redo?.();
  }, { enabled: keys, ambient: true, phase: "bubble" });
  if (!review || !shown) return null;
  const { submitting } = review;
  // One pink button at a time: a box being written in has the pink Send.
  const boxOpen = (review.selection?.writing ?? false) || (comments?.boxEngaged ?? false);
  const html = kind === "html" && !touch;
  const undoLabel = formatMessage({ id: "artifacts.review.undo" });
  const redoLabel = formatMessage({ id: "artifacts.review.redo" });
  const undoable = draftCount > 0 || canUndo || canRedo;
  // Nothing to draw: a file with no Pick Element, and nothing yet to undo or send.
  if (!html && !undoable) return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-float flex justify-center px-3">
      <div
        role="group"
        aria-label={formatMessage({ id: "artifacts.review.barLabel" })}
        className="pointer-events-auto flex max-w-full min-w-0 items-center gap-1 rounded-container bg-layer-popover p-1 text-foreground shadow-float ring-1 ring-line-seam ring-inset"
        data-testid="artifact-review-bar"
        data-count={draftCount}
      >
        {html ? (
          <PanelToggleAction pressed={commenting} onPressedChange={pick} data-testid="artifact-review-pick">
            <SquareDashedMousePointer />
            <span>{formatMessage({ id: "artifacts.review.pickElement" })}</span>
          </PanelToggleAction>
        ) : null}
        {undoable ? (
          <>
            {html ? <Separator orientation="vertical" className="mx-0.5 h-5 self-center" /> : null}
            <Tooltip content={undoLabel}>
              <Button variant="ghost" size="icon-md" aria-label={undoLabel} onClick={doUndo} disabled={!canUndo || stepping} data-testid="artifact-review-undo">
                <Undo2 />
              </Button>
            </Tooltip>
            <Tooltip content={redoLabel}>
              <Button variant="ghost" size="icon-md" aria-label={redoLabel} onClick={doRedo} disabled={!canRedo || stepping} data-testid="artifact-review-redo">
                <Redo2 />
              </Button>
            </Tooltip>
          </>
        ) : null}
        {draftCount > 0 ? (
          <>
            <Separator orientation="vertical" className="mx-0.5 h-5 self-center" />
            <DiscardAllInPlace count={draftCount} disabled={submitting} />
            <Button variant={boxOpen ? "outline" : "primary"} size="md" onClick={send} disabled={submitting} data-testid="artifact-review-bar-send" data-variant={boxOpen ? "outline" : "primary"}>
              {formatMessage({ id: "artifacts.review.sendDrafts" }, { count: draftCount })}
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The bar's Discard All, confirmed in place: a popover on the button (not a dialog in the middle of
 * the screen): the title (it counts the drafts), a red banner (it can't be undone: DS AlertDialog's
 * rule for a confirmation that can't be undone), Cancel (focused first, so Enter right after it opens
 * takes nothing away) and the red Discard Drafts.
 * A failure keeps it open and says so.
 */
function DiscardAllInPlace({ count, disabled }: { count: number; disabled: boolean }) {
  const { formatMessage } = useIntl();
  const review = useArtifactReview();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const change = useCallback((next: boolean) => {
    setOpen(next);
    setFailed(false);
  }, []);
  const close = useCallback(() => change(false), [change]);
  // No backdrop: a press in the Artifact's page cancels it, as a press anywhere else does.
  useCloseOnExternalLeave(open, close);
  const discardAll = review?.discardAll;
  const confirm = useCallback(async () => {
    setBusy(true);
    setFailed(false);
    try {
      await discardAll?.();
      setOpen(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, [discardAll]);
  const title = formatMessage({ id: "artifacts.review.discardTitle" }, { count });
  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger
        render={(
          <Button variant="ghost" size="md" disabled={disabled} data-testid="artifact-review-bar-discard">
            {formatMessage({ id: "artifacts.review.discardAll" })}
          </Button>
        )}
      />
      <PopoverContent side="top" align="end" sideOffset={8} initialFocus={cancelRef} aria-label={title} className="w-[320px] max-w-[calc(100vw-2rem)]" data-testid="artifact-review-discard-popover">
        <PopoverHeader>
          <PopoverTitle>{title}</PopoverTitle>
        </PopoverHeader>
        <PopoverBody className="flex flex-col gap-3">
          <Banner status="destructive" size="sm" role="note">
            <BannerDescription>{helperText(formatMessage({ id: "artifacts.review.discardBody" }), { why: "consequence", about: "review drafts" })}</BannerDescription>
          </Banner>
          {failed ? (
            <Banner status="warning" size="sm" role="alert" data-testid="artifact-review-discard-failed">
              <BannerTitle>{formatMessage({ id: "common.confirm.somethingWentWrong" })}</BannerTitle>
            </Banner>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button ref={cancelRef} variant="ghost" size="md" onClick={close} data-testid="artifact-review-discard-cancel">
              {formatMessage({ id: "artifacts.comments.cancel" })}
            </Button>
            <Button variant="danger" size="md" onClick={confirm} disabled={busy} data-testid="artifact-review-bar-discard-confirm">
              {formatMessage({ id: "artifacts.review.discardConfirm" })}
            </Button>
          </div>
        </PopoverBody>
      </PopoverContent>
    </Popover>
  );
}

/**
 * What a selection or a picked block opens, in A and B alike: a selection, the Comment button at
 * its end (raft-ui TextSelectionToolbar, one button: #proj-workspace:#148), which turns the same
 * card into the comment box there; a picked block (B) or the page's own button (B) opens the box at
 * once. The box (ArtifactCommentBox `draftOption`) sends now or saves a draft. Beside the selection
 * on a desktop (Popover), a bottom sheet on a phone. Opened by the page's report, so armed for its
 * first moments; C also, on a phone, as a bottom sheet.
 */
export function ArtifactReviewLayer({ viewer }: { viewer: () => HTMLElement | null }) {
  const review = useArtifactReview();
  const phone = useArtifactPhoneLayout();
  if (!review) return null;
  const { selection, status, draftView } = review;
  return (
    <>
      {draftView && status !== "reviewing" ? <DraftView key={draftView.key} view={draftView} phone={phone} /> : null}
      {selection && status !== "reviewing" ? <SelectionBox key={selection.key} selection={selection} phone={phone} viewer={viewer} /> : null}
      {status === "reviewing" && phone ? <ArtifactReviewSheet /> : null}
    </>
  );
}

/**
 * A draft's own view, opened by its marker in the page (Porthole `activated`, the page's word) or
 * beside a text or csv file's lines or rows (Raft's own marker, ArtifactShellComments): beside the
 * marker on a desktop (Popover), a bottom sheet on a phone. Opened by the page's word it is armed
 * for its first moments and takes no focus, as every view a frame's report opens (THREAT_MODEL §6);
 * by Raft's own marker it is neither, as a thread's card from those markers. It reads the draft and
 * offers Edit and Send (#proj-workspace:#148, #421): Send posts only this author-written draft as a
 * single comment (guarded by `useArmed` when `fromPage` is true, as a thread card's Resolve is),
 * turning into its thread's card in place while keeping the other drafts; Delete stays behind ⋯ and
 * a confirmation (P107, co-design S2/S6), however it was opened; once confirmed it goes as any
 * draft's (useDeleteDraft), its toast's Undo included. Never C itself.
 */
function DraftView({ view, phone }: { view: ArtifactDraftView; phone: boolean }) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const review = useArtifactReview()!;
  const comments = useArtifactComments();
  const reasonId = useId();
  const armed = useArmed(view.fromPage ? view.key : null);
  const anchor = useMemo(() => anchorAt(view.rect, view.liveAnchor), [view.rect, view.liveAnchor]);
  const [editing, setEditing] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  // The view closes while its delete is being confirmed; asked (and so cancelled, the draft still
  // here), it opens again with focus on its ⋯, where the person was. A view the page opened takes none.
  const [askedIn, setAskedIn] = useState<number | null>(null);
  const onAsked = useCallback((deleted: boolean) => {
    if (!deleted) setAskedIn(view.key);
  }, [view.key]);
  const initialFocus = askedIn === view.key ? moreButton : view.fromPage ? false : undefined;
  const [deleteDraft, deleteDialog] = useDeleteDraft({ askFirst: true, onAsked });
  const confirming = deleteDialog !== null;
  const { closeDraftView, updateDraft, sendDraft, submitting } = review;
  const draft = review.drafts?.find((d) => d.id === view.draftId) ?? null;
  // On the dismissal layer (artifactDismissLayer): a press outside it in Raft, or on a desktop in
  // the Artifact's page, closes it unless its Edit box holds typed words; Esc closes it (an Esc the
  // edit box took leaves the view open); one card at a time; a press on its own marker in the page
  // leaves it closed (`mark`), as a thread's card. Opened by a marker in the page, it takes no
  // focus: the focus stays in the frame, and Esc there is the page's to report (artifactPageSignals).
  // While the delete is being confirmed the dialog is the view (not open here: a press in it would
  // be one outside this).
  const popup = useRef<HTMLDivElement | null>(null);
  const { change } = useDismissable(!confirming, {
    surface: draftViewSurface(phone),
    mark: view.draftId,
    element: () => popup.current,
    close: closeDraftView,
  });
  const close = useCallback((open: boolean, details?: { reason?: string; event?: Event }) => {
    if (!confirming) change(open, details);
  }, [confirming, change]);
  // The surface's own parts (ArtifactCardShell): beside its marker on a desktop, the same focus on a phone's sheet.
  const sheetPart = useMemo(() => ({ ref: popup, initialFocus }), [initialFocus]);
  const popoverPart = useMemo(() => ({ ref: popup, anchor, side: "right" as const, initialFocus }), [anchor, initialFocus]);
  // Drawn and focused within the press (flushSync), as Reply: iOS Safari opens the keyboard only for a focus made during
  // the tap itself, and an Edit is the person asking to type, on touch too.
  const startEditing = useCallback(() => flushSync(() => setEditing(true)), []);
  // Saved or left, the box goes and its focus with it: back on Edit, where the person was (only
  // focus that fell with the box, focusLost), so the view's Esc and Tab still work from the keyboard.
  const editButton = useRef<HTMLButtonElement>(null);
  const edited = useRef(false);
  const stopEditing = useCallback(() => {
    edited.current = true;
    setEditing(false);
  }, []);
  useLayoutEffect(() => {
    if (editing || !edited.current) return;
    edited.current = false;
    const button = editButton.current;
    if (button && focusLost(null, button.ownerDocument)) button.focus({ preventScroll: true });
  }, [editing]);
  const askDelete = useCallback(() => {
    if (armed) return;
    if (draft) void deleteDraft(draft);
  }, [armed, draft, deleteDraft]);
  const draftId = view.draftId;
  const sendThisDraft = useCallback(() => {
    if (armed) return;
    void sendDraft?.(draftId, { rect: view.rect, liveAnchor: view.liveAnchor ?? null, bubbleKey: null });
  }, [armed, sendDraft, draftId, view.rect, view.liveAnchor]);
  const body = draft?.body;
  const batch = useMemo<ArtifactCommentBoxBatch>(() => ({
    label: formatMessage({ id: "artifacts.review.save" }),
    initial: body,
    draftId,
    onSubmit: (next) => updateDraft(draftId, next),
    busy: submitting,
    images: draft?.images,
  }), [formatMessage, body, draftId, updateDraft, submitting, draft?.images]);
  const target = draft?.target;
  const mode = useMemo(() => (target ? { kind: "new" as const, target, replyTo: null } : null), [target]);
  if (!draft || !mode) return null;
  const excerpt = draftExcerpt(draft, intl, null);
  const rejection = review.problem?.kind === "rejected" && review.problem.rejection.draftId === draft.id ? review.problem.rejection : null;
  const reason = rejection ? draftReason(rejection, draft, intl) : null;
  const label = formatMessage({ id: "artifacts.review.draftViewLabel" });
  const moreLabel = formatMessage({ id: "artifacts.review.draftMore" });
  const place = draft.target.scope === "file" && draft.target.anchor
    ? <DraftPlace anchor={draft.target.anchor} />
    : draft.target.scope === "file" ? draft.target.path : formatMessage({ id: "artifacts.comments.groupArtifact" });
  const card = (
    <CommentCard
      active
      aria-invalid={rejection !== null || undefined}
      aria-describedby={reason ? reasonId : undefined}
      className={rejection ? "border-danger" : "border-dashed"}
      data-testid="artifact-draft-view-card"
      data-draft-id={draft.id}
      data-rejected={rejection?.code ?? undefined}
    >
      <CommentCardMeta>
        {/* Said in words, beside the dashed edge: this one isn't posted yet. DS Badge's hairline tag. */}
        <Badge appearance="outline" className="shrink-0" data-testid="artifact-draft-view-tag">
          {formatMessage({ id: "artifacts.review.draftTag" })}
        </Badge>
        <span className="min-w-0 flex-1 truncate">{place}</span>
        {editing ? null : (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={(
                <Button ref={moreButton} variant="ghost" size="icon-sm" className={DRAFT_LINE_END_BUTTON} aria-label={moreLabel} disabled={submitting} data-testid="artifact-draft-view-more">
                  <EllipsisVertical />
                </Button>
              )}
            />
            <DropdownMenuContent side="bottom" align="end" aria-label={moreLabel}>
              <DropdownMenuItem onClick={askDelete} aria-label={formatMessage({ id: "artifacts.review.deleteDraftNamed" }, { excerpt })} data-testid="artifact-draft-view-delete">
                <Trash2 />
                {formatMessage({ id: "artifacts.review.delete" })}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </CommentCardMeta>
      {editing ? (
          <ArtifactDismissableBox onDismiss={stopEditing}>
            <ArtifactCommentBox mode={mode} batch={batch} autoFocusKey={draft.id} onDone={stopEditing} onCancel={stopEditing} />
          </ArtifactDismissableBox>
      ) : (
        <>
          <Text.Sans size="body" render={DRAFT_BODY_ELEMENT} data-testid="artifact-draft-view-body">
            <ArtifactCommentText body={draft.body} viewer={comments?.viewer ?? null} />
          </Text.Sans>
          <ArtifactCommentGallery artifactId={comments?.data.card.id ?? null} images={draft.images} />
          {reason ? (
            <Text.Sans id={reasonId} role="alert" size="small" variant="danger" data-testid="artifact-draft-view-reason">{reason}</Text.Sans>
          ) : null}
          {/* From day 25 it says when it goes, as C did: there is no list of drafts to read it in. */}
          {draftExpiresSoon(draft) ? (
            <Text.Sans size="small" variant="warning" data-testid="artifact-draft-view-expires">
              {formatMessage({ id: "artifacts.review.expires" }, { days: draftDaysLeft(draft) })}
            </Text.Sans>
          ) : null}
          <div className="flex flex-wrap gap-1">
            <Button ref={editButton} variant="ghost" size="md" onClick={startEditing} disabled={submitting} aria-label={formatMessage({ id: "artifacts.review.editDraftNamed" }, { excerpt })} data-testid="artifact-draft-view-edit">
              <Pencil data-icon="inline-start" />
              {formatMessage({ id: "artifacts.review.edit" })}
            </Button>
            <Button variant="outline" size="md" onClick={sendThisDraft} disabled={submitting} aria-label={formatMessage({ id: "artifacts.review.sendDraftNamed" }, { excerpt })} data-testid="artifact-draft-view-send">
              {formatMessage({ id: "artifacts.comments.send" })}
            </Button>
          </div>
        </>
      )}
    </CommentCard>
  );
  return (
    <>
      {/* Opened by the page's report: no focus (no keyboard on a phone either); by Raft's own marker, focus in it. */}
      <ArtifactCardShell
        phone={phone}
        open={!confirming}
        onOpenChange={close}
        label={label}
        testId="artifact-draft-view"
        armed={armed}
        sheet={sheetPart}
        popover={popoverPart}
      >
        {card}
      </ArtifactCardShell>
      {deleteDialog}
    </>
  );
}
