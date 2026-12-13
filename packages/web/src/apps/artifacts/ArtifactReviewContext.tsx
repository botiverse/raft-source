import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { useIntl } from "react-intl";
import type { ReactNode } from "react";
import { isArtifactFramedKind, keepArtifactCommentPlace } from "@botiverse/raft-shared";
import type { ArtifactCommentDraftId, ArtifactCommentId, ArtifactCommentPart, ArtifactCommentPlace, ArtifactReviewDraftSent, ArtifactReviewSubmitted, ObjectFileId } from "@botiverse/raft-shared";
import type { AnnotateMode, AnnotationRect, AnnotationReport } from "@botiverse/porthole";
import type { PortholeFrameHandle } from "@botiverse/porthole/react";

import { commentMarks } from "./artifactCommentMarks";
import { inClient, useArtifactComments } from "./ArtifactCommentsContext";
import { pageEscaped } from "./artifactPageSignals";
import { isModalLayerOpen } from "../../features/shortcuts";
import { timersOf, useOwnerDocument } from "../../utils/ownerDocument";
import type { PageCommentRequest } from "./artifactPageComments";
import type { ArtifactCommentTarget, FrameBox, SentFrom } from "./ArtifactCommentsContext";
import { composerPlace, placeStore } from "./artifactTrackedPlaces";
import type { SelectionFollow } from "./artifactTrackedPlaces";
import { artifactErrorCode } from "./artifactApi";
import { useToast } from "@botiverse/raft-ui";
import { draftInputBody, newReviewClientKey } from "./artifactReviewDrafts";
import { isTransient, reviewReducer, storedAnchor, textSelectionKey } from "./artifactReviewShapes";
import type { ArtifactDraftView, ArtifactReviewProblem, ArtifactReviewSelection, ArtifactReviewState, ArtifactReviewStatus } from "./artifactReviewShapes";
import { artifactSource } from "./artifactSource";
import { useWorkspaceArtifactsEnabled } from "./useWorkspaceArtifactsEnabled";
import { useDraftHistory } from "./artifactDraftHistory";
import type { DraftHistoryStep, DraftWrites } from "./artifactDraftHistory";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { useSignedInPersonId } from "../../store/signedInPerson";
import { syncArtifactReviewDraftsForItem } from "./artifactDraftsStore";

import { ArtifactReviewContext as Context, useArtifactReview } from "./artifactReviewContextRef";

export { useArtifactReview };
export type { ArtifactDraftView, ArtifactReviewProblem, ArtifactReviewSelection, ArtifactReviewStatus } from "./artifactReviewShapes";

/** A touch screen: in comment mode an HTML page's blocks are held to comment on them, never tapped (P112's `"hold"`). */
export const TOUCH_QUERY = "(pointer: coarse)";

/** Replays a captured review context value into a workspace tab slot without remounting or portaling. */
export function ArtifactReviewContextReplay({ value, children }: { value: ArtifactReviewState | null; children: ReactNode }) {
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function ArtifactReviewProvider({ children }: { children: ReactNode }) {
  const enabled = useWorkspaceArtifactsEnabled();
  const comments = useArtifactComments();
  if (!comments) return <>{children}</>;
  // The same provider with the flag off as on, so the flag turning on never remounts what is under
  // it: the canonical link's page enters its server, whose flags answer after the frame has
  // mounted on `open`'s ticket, and a remount would ask the frame route for another (#107).
  return <ReviewProvider key={comments.data.card.id} enabled={enabled}>{children}</ReviewProvider>;
}

/** `enabled` false (the flag off, or still loading): no comment mode, nothing loaded, null for everyone below. */
function ReviewProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const { formatMessage } = useIntl();
  const toast = useToast(); // The surface's own window's (an object window's, #337 PR3): its toasts, dialogs and timers.
  const ownDoc = useOwnerDocument();
  const comments = useArtifactComments()!;
  const { data, shownPath, framePage } = comments;
  const id = data.card.id;
  const version = data.card.version;
  const draftsOffered = enabled && data.capabilities.comment && shownPath !== null;
  const canComment = draftsOffered && isArtifactFramedKind(data.card.kind);
  const [{ status, drafts, draftsFailed }, dispatch] = useReducer(reviewReducer, { status: "browsing", reviewFrom: "browsing", drafts: null, draftsFailed: false });
  const setStatus = useCallback((next: Exclude<ArtifactReviewStatus, "reviewing">) => dispatch({ type: "status", status: next }), []);
  const [selection, setSelection] = useState<ArtifactReviewSelection | null>(null);
  const [problem, setProblem] = useState<ArtifactReviewProblem | null>(null);
  // This review's submit key: made at its first attempt and sent again on a retry, as long as
  // nothing in the drafts changed in between (any write drops it, so a replay can't stand in for
  // drafts the server never saw), and dropped once the server has answered for it.
  const clientKey = useRef<string | null>(null);
  // One submit at a time, whatever view started it (the panel, the sheet); the writes wait it out.
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [toggleFocus, setToggleFocus] = useState(0);
  const [reviewFocus, setReviewFocus] = useState<ArtifactReviewState["reviewFocus"]>({ draftId: null, key: 0 });
  const [draftView, setDraftView] = useState<ArtifactDraftView | null>(null);
  const closeDraftView = useCallback(() => setDraftView(null), []);
  const selectionKey = useRef(0);
  // Whether B's box (or A's Comment box) holds the person's own words: a selection then leaves it
  // be (B asks the page for no pick while its box is open at all, `annotating`).
  const [composerHasOwnText, setComposerHasOwnText] = useState(false);
  // Porthole ends a pick with its report (a picked block, Esc in the page), and the frame asks the
  // page again only for a change of what it asks: so the ask goes once a pick ends (`pickPaused`)
  // and comes back a moment later, after the frame has let it go, and the page picks anew.
  const [pickEnds, setPickEnds] = useState(0);
  const [pickAskedAgain, setPickAskedAgain] = useState(0);
  useEffect(() => {
    if (pickEnds === 0) return;
    // A timer, so the frame has been told the ask went (its effect, this commit) before it comes back.
    const timer = timersOf(ownDoc).setTimeout(() => setPickAskedAgain(pickEnds), 0);
    return () => timersOf(ownDoc).clearTimeout(timer);
  }, [pickEnds, ownDoc]);
  const pickPaused = pickAskedAgain !== pickEnds;
  const pickEnded = useCallback(() => setPickEnds((n) => n + 1), []);
  const heardSelection = useRef<string | null>(null);
  const spentSelection = useRef<string | null>(null);
  const frameHandle = useRef<PortholeFrameHandle | null>(null);
  const [selectionPlaces] = useState(() => placeStore<SelectionFollow>());
  const takeSelection = useCallback(() => {
    heardSelection.current = null;
    spentSelection.current = null;
    frameHandle.current?.clearSelection();
  }, []);

  const [draftsLoad, setDraftsLoad] = useState(0);
  const reloadDrafts = useCallback(() => setDraftsLoad((n) => n + 1), []);
  useEffect(() => {
    if (!draftsOffered) return;
    let cancelled = false;
    artifactSource().reviewDrafts(id).then(
      (answer) => { if (!cancelled) dispatch({ type: "draftsLoaded", drafts: answer.drafts }); },
      () => { if (!cancelled) dispatch({ type: "draftsFailed" }); },
    );
    return () => { cancelled = true; };
  }, [id, draftsOffered, draftsLoad]);
  const draftCount = drafts?.length ?? 0;
  const draftsRef = useRef(drafts);
  useLayoutEffect(() => {
    draftsRef.current = drafts;
  }, [drafts]);
  const signedInUserId = useSignedInPersonId();
  const artifactTitle = data.card.title;
  useEffect(() => {
    if (!draftsOffered || drafts === null) return;
    syncArtifactReviewDraftsForItem(signedInUserId, id, artifactTitle, drafts);
  }, [draftsOffered, drafts, signedInUserId, id, artifactTitle]);

  const selectionOpen = selection !== null;
  useLayoutEffect(() => {
    if (!selectionOpen) spentSelection.current = heardSelection.current;
  }, [status, selectionOpen]);

  const closeCommentsCard = comments.closeBubble;
  const enterCommenting = useCallback(() => {
    setSelection(null);
    setDraftView(null);
    closeCommentsCard();
    setStatus("commenting");
  }, [setStatus, closeCommentsCard]);
  const done = useCallback(() => {
    setSelection(null);
    setDraftView(null);
    setStatus("browsing");
  }, [setStatus]);
  const setListOpen = comments.setPanelOpen;
  // C, only for a send refused (co-design S6: never a frame's report).
  const openReview = useCallback(() => {
    setSelection(null);
    setDraftView(null);
    setListOpen(false);
    closeCommentsCard();
    setReviewFocus((current) => ({ draftId: null, key: current.key + 1 }));
    dispatch({ type: "review" });
  }, [setListOpen, closeCommentsCard]);
  const leaveReview = useCallback(() => dispatch({ type: "leaveReview" }), []);
  const clearSelection = useCallback(() => {
    setComposerHasOwnText(false);
    setSelection(null);
  }, []);

  const targetOf = useCallback((at: ArtifactReviewSelection): ArtifactCommentTarget => ({ scope: "file", path: framePage.of(at.pagePlace)!, anchor: at.place }), [framePage]);
  const commentNow = useCallback(() => {
    setComposerHasOwnText(false);
    setSelection((current) => (current ? { ...current, writing: true } : current));
  }, []);
  const commentSent = useCallback(() => {
    takeSelection();
    clearSelection();
  }, [takeSelection, clearSelection]);
  const commentsOpenFromPage = comments.openFromPage;
  const askPageOpen = comments.askPageOpen;
  const cardHeld = comments.cardHeld;
  const captureAnchor = comments.frame.captureAnchor;
  const openFromPage = useCallback((request: PageCommentRequest, frameRect: AnnotationRect | null = null) => {
    if (cardHeld) return false;
    if (status === "browsing") return !selection?.writing && commentsOpenFromPage(request, frameRect);
    if (status === "reviewing" || !canComment || selection?.writing || draftView) return false;
    if (!askPageOpen(false)) return false;
    selectionKey.current += 1;
    setComposerHasOwnText(false);
    const rect = frameRect ? { x: frameRect.x + frameRect.width / 2, y: frameRect.y, width: 0, height: 0 } : null;
    setSelection({
      place: { type: "page", data: request.anchor },
      rect,
      liveAnchor: captureAnchor?.(rect) ?? null,
      key: selectionKey.current,
      writing: true,
      fromPage: { draft: request.draft },
    });
    return true;
  }, [status, commentsOpenFromPage, askPageOpen, canComment, selection, draftView, cardHeld, captureAnchor]);

  /** Every draft write: none while a submit is out, and the next submit is a new attempt. */
  const beginWrite = useCallback(() => {
    if (submittingRef.current) throw new Error("a review is being submitted");
    clientKey.current = null;
  }, []);
  const clearProblemOf = useCallback((draftId: ArtifactCommentDraftId | null) => {
    setProblem((current) => (current?.kind === "rejected" && current.rejection.draftId === draftId ? null : current));
  }, []);
  const clearProblemAfterSend = useCallback((draftId: ArtifactCommentDraftId, remainingCount: number) => {
    setProblem((current) => {
      if (!current || remainingCount === 0) return null;
      if (current.kind === "rejected" && current.rejection.draftId !== null && current.rejection.draftId !== draftId) return current;
      return null;
    });
  }, []);
  const writeCreate = useCallback<DraftWrites["create"]>(async ({ version: on, target, place, replyTo, body, images }) => {
    beginWrite();
    try {
      const { draft } = await artifactSource().createReviewDraft(id, { version: on, target, ...(place ? { place } : {}), body: draftInputBody(body), ...(replyTo ? { replyTo } : {}), ...(images?.length ? { images } : {}) });
      dispatch({ type: "draftAdded", draft });
      if (draftsFailed) reloadDrafts();
      return draft;
    } catch (error) {
      if (artifactErrorCode(error) === "DRAFT_LIMIT") reloadDrafts();
      throw error;
    }
  }, [id, beginWrite, draftsFailed, reloadDrafts]);
  const writeEdit = useCallback(async (draftId: ArtifactCommentDraftId, body: ArtifactCommentPart[]) => {
    beginWrite();
    try {
      const { draft } = await artifactSource().editReviewDraft(id, draftId, draftInputBody(body));
      dispatch({ type: "draftUpdated", draft });
      clearProblemOf(draftId);
      return draft;
    } catch (error) {
      if (artifactErrorCode(error) === "DRAFT_NOT_FOUND") reloadDrafts();
      throw error;
    }
  }, [id, beginWrite, clearProblemOf, reloadDrafts]);
  const writeRemove = useCallback(async (draftId: ArtifactCommentDraftId) => {
    beginWrite();
    try {
      await artifactSource().deleteReviewDraft(id, draftId);
    } catch (error) {
      if (artifactErrorCode(error) !== "DRAFT_NOT_FOUND") throw error;
    }
    dispatch({ type: "draftRemoved", draftId });
    setDraftView((view) => (view?.draftId === draftId ? null : view));
    clearProblemOf(draftId);
  }, [id, beginWrite, clearProblemOf]);
  const historyWrites = useMemo<DraftWrites>(() => ({
    create: writeCreate,
    edit: async (draftId, body) => { await writeEdit(draftId, body); },
    remove: writeRemove,
  }), [writeCreate, writeEdit, writeRemove]);
  const historyFailed = useCallback((direction: "undo" | "redo") => {
    toast.error(formatMessage({ id: direction === "undo" ? "artifacts.review.undoFailed" : "artifacts.review.redoFailed" }), { priority: "low" });
  }, [formatMessage, toast]);
  const history = useDraftHistory(historyWrites, historyFailed);
  const { created, edited, deleted, sent: sentHistory, clear: clearHistory } = history;

  const addDraftAt = useCallback(async (target: ArtifactCommentTarget, body: ArtifactCommentPart[], images?: ObjectFileId[], place?: ArtifactCommentPlace | null) => {
    created(await writeCreate({ version, target, ...(place ? { place } : {}), replyTo: null, body, images }));
  }, [version, writeCreate, created]);
  const addDraft = useCallback(async (body: ArtifactCommentPart[], images?: ObjectFileId[]) => {
    if (!selection) throw new Error("no selection for the draft");
    await addDraftAt(targetOf(selection), body, images, selection.pagePlace);
  }, [selection, targetOf, addDraftAt]);
  const addReplyDraft = useCallback(async (replyTo: ArtifactCommentId, body: ArtifactCommentPart[], images?: ObjectFileId[]) => {
    created(await writeCreate({ version, target: { scope: "artifact" }, replyTo, body, images }));
  }, [version, writeCreate, created]);
  const updateDraft = useCallback(async (draftId: ArtifactCommentDraftId, body: ArtifactCommentPart[]) => {
    const before = drafts?.find((d) => d.id === draftId) ?? null;
    const after = await writeEdit(draftId, body);
    if (before) edited(before, after);
  }, [drafts, writeEdit, edited]);
  const removeDraft = useCallback(async (draftId: ArtifactCommentDraftId): Promise<DraftHistoryStep | null> => {
    const gone = drafts?.find((d) => d.id === draftId) ?? null;
    await writeRemove(draftId);
    return gone ? deleted(gone) : null;
  }, [drafts, writeRemove, deleted]);
  const discardAll = useCallback(async () => {
    beginWrite();
    await artifactSource().discardReviewDrafts(id);
    dispatch({ type: "emptied" });
    setProblem(null);
    clearHistory();
  }, [id, beginWrite, clearHistory]);
  const added = comments.added;
  const revealSent = comments.revealSent;
  const panelOpen = comments.panelOpen;
  const reloadComments = comments.reload;
  const setPanelOpen = comments.setPanelOpen;
  const inReview = status === "reviewing";
  const sendDraft = useCallback(async (draftId: ArtifactCommentDraftId, from: SentFrom | null = null): Promise<boolean> => {
    if (submittingRef.current) return false;
    submittingRef.current = true;
    setSubmitting(true);
    clientKey.current = null;
    try {
      let result: ArtifactReviewDraftSent;
      try {
        result = await artifactSource().sendReviewDraft(id, draftId);
      } catch (error) {
        const code = artifactErrorCode(error);
        if (isTransient(error)) {
          toast.error(formatMessage({ id: "artifacts.review.submitFailed" }), { priority: "low" });
          return false;
        }
        if (code === "DRAFT_NOT_FOUND") {
          const remainingCount = (draftsRef.current ?? []).filter((d) => d.id !== draftId).length;
          clearProblemAfterSend(draftId, remainingCount);
          sentHistory(draftId);
          setDraftView((view) => (view?.draftId === draftId ? null : view));
          dispatch({ type: "draftSent", draftId });
          reloadDrafts();
          reloadComments();
          toast.info(formatMessage({ id: "artifacts.review.noDrafts" }));
          return false;
        }
        if (code === "DRAFTS_CHANGED") {
          reloadDrafts();
          setProblem({ kind: "draftsChanged" });
          if (!inReview) openReview();
          return false;
        }
        setProblem({ kind: "refused", code: code === "NOT_VISIBLE" || code === "VERSION_NOT_FOUND" || code === "FORBIDDEN" ? code : "other" });
        if (!inReview) openReview();
        return false;
      }
      if (result.status === "rejected") {
        // Shown in place on the draft card itself (#421); in C, focused as well.
        setProblem({ kind: "rejected", rejection: result });
        if (inReview && result.draftId) setReviewFocus((current) => ({ draftId: result.draftId, key: current.key + 1 }));
        return false;
      }
      const remainingCount = (draftsRef.current ?? []).filter((d) => d.id !== draftId).length;
      clearProblemAfterSend(draftId, remainingCount);
      sentHistory(draftId);
      setDraftView((view) => (view?.draftId === draftId ? null : view));
      dispatch({ type: "draftSent", draftId });
      if (inReview) {
        added(result.comment);
        if (remainingCount === 0) {
          setPanelOpen(true);
          setToggleFocus((n) => n + 1);
        }
      } else if (result.comment.replyTo !== null && !from && !panelOpen) {
        // Sent from a pending reply inside a floating thread card: becomes a live reply in that card without opening the list.
        added(result.comment);
      } else {
        revealSent(result.comment, from);
      }
      return true;
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [id, inReview, panelOpen, openReview, added, revealSent, reloadComments, reloadDrafts, setPanelOpen, clearProblemAfterSend, sentHistory, formatMessage, toast]);
  const submit = useCallback(async (options?: { openPanel?: boolean }): Promise<void> => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    clientKey.current ??= newReviewClientKey();
    try {
      let result: ArtifactReviewSubmitted;
      try {
        result = await artifactSource().submitReview(id, { version, summary: null, clientKey: clientKey.current });
      } catch (error) {
        const code = artifactErrorCode(error);
        if (isTransient(error)) {
          toast.error(formatMessage({ id: "artifacts.review.submitFailed" }), { priority: "low" });
          return;
        }
        clientKey.current = null;
        if (code === "DRAFTS_CHANGED") {
          reloadDrafts();
          setProblem({ kind: "draftsChanged" });
          if (!inReview) openReview();
          return;
        }
        if (code === "NO_DRAFTS" || code === "CLIENT_KEY_REUSED") {
          setProblem(null);
          dispatch({ type: "emptied" });
          clearHistory();
          reloadDrafts();
          reloadComments();
          toast.info(formatMessage({ id: code === "NO_DRAFTS" ? "artifacts.review.noDrafts" : "artifacts.review.alreadySubmitted" }));
          return;
        }
        setProblem({ kind: "refused", code: code === "NOT_VISIBLE" || code === "VERSION_NOT_FOUND" || code === "FORBIDDEN" ? code : "other" });
        if (!inReview) openReview();
        return;
      }
      clientKey.current = null;
      if (result.status === "rejected") {
        setProblem({ kind: "rejected", rejection: result });
        if (!inReview) openReview();
        const { draftId } = result;
        if (draftId) setReviewFocus((current) => ({ draftId, key: current.key + 1 }));
        return;
      }
      for (const comment of result.comments) added(comment);
      dispatch({ type: "emptied" });
      setProblem(null);
      clearHistory();
      if (options?.openPanel !== false) {
        setPanelOpen(true);
        setToggleFocus((n) => n + 1);
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [id, version, inReview, openReview, added, reloadComments, reloadDrafts, setPanelOpen, clearHistory, formatMessage, toast]);

  const { canUndo, canRedo, busy: historyBusy, undo, redo, undoStep, watch } = history;
  const historyView = useMemo(() => ({ canUndo, canRedo, busy: historyBusy, undo, redo, undoStep, watch }), [canUndo, canRedo, historyBusy, undo, redo, undoStep, watch]);

  const handleEscape = useCallback(() => {
    if (draftView || selection?.writing) return false;
    if (selection) {
      clearSelection();
      return true;
    }
    if (status === "commenting") {
      done();
      return true;
    }
    if (status === "reviewing") {
      leaveReview();
      return true;
    }
    return false;
  }, [draftView, selection, status, clearSelection, done, leaveReview]);

  const marginShown = comments.margin.shown;
  const marks = useMemo(
    () => commentMarks(comments.comments, drafts, framePage.path, { parentsMayBeOlder: comments.hasEarlier, margin: marginShown }),
    [comments.comments, comments.hasEarlier, drafts, framePage.path, marginShown],
  );
  const rawFocus = comments.frame.focusedMark, focusId = typeof rawFocus === "string" ? rawFocus : rawFocus?.id ?? null;
  const focusedMark = focusId && marks.some((m) => m.id === focusId) ? rawFocus : null;
  const trackedMark = comments.frame.trackedMark;
  const trackedSelection = status !== "reviewing" && selection?.writing === true && selection.place.type === "annotation";
  const touch = useMediaQuery(TOUCH_QUERY);
  const askFor = useCallback((kind: "html" | "markdown" | "pdf"): AnnotateMode | null => {
    if (!canComment || status === "reviewing") return null;
    if (kind === "html") {
      // Touch screens report text selections (feeding the inline quote strip with × above the
      // phone talk bar) while keeping element picking off on phones (#proj-workspace:#460).
      if (touch) return { elements: false, text: true };
      if (status !== "commenting") return { elements: false, text: true };
      if (pickPaused || selection?.writing) return null;
      return { elements: true, text: false };
    }
    return { elements: false, text: true };
  }, [canComment, status, selection, touch, pickPaused]);
  const asked = useRef<AnnotateMode | null>(null);
  const annotating = useCallback((kind: "html" | "markdown" | "pdf") => (asked.current = askFor(kind)), [askFor]);
  const openThreadFromFrame = comments.openThreadFromFrame;
  const commentsAnnotation = comments.frame.onAnnotation;
  const draftViewKey = useRef(0);
  const onAnnotation = useCallback((report: AnnotationReport, frameBox: FrameBox | null) => {
    switch (report.type) {
      case "selected": {
        const heard = textSelectionKey(report.anchor);
        heardSelection.current = heard;
        if (heard !== null && heard === spentSelection.current) return;
        spentSelection.current = null;
        if (report.anchor.kind === "element") pickEnded();
        if (!canComment || status === "reviewing" || cardHeld) return;
        if (selection?.writing && (composerHasOwnText || report.anchor.kind === "element")) return;
        selectionKey.current += 1;
        const rect = composerPlace(report, frameBox, { element: report.anchor.kind === "element", point: report.pointDocument });
        setSelection({ place: { type: "annotation", data: storedAnchor(report) }, rect, liveAnchor: captureAnchor?.(rect) ?? null, key: selectionKey.current, writing: report.anchor.kind === "element", ...(report.pointDocument ? { point: report.pointDocument } : {}), pagePlace: keepArtifactCommentPlace(report.place) });
        return;
      }
      case "unselected":
        heardSelection.current = null;
        spentSelection.current = null;
        setSelection((current) => (current?.writing ? current : null));
        return;
      case "cancelled": {
        const request = asked.current;
        if (request === null) return;
        if (request.elements === true) asked.current = request.text ? { ...request, elements: false } : null;
        pickEnded();
        if (status === "reviewing" || isModalLayerOpen(ownDoc) || pageEscaped(ownDoc.defaultView ?? window)) return;
        handleEscape();
        return;
      }
      case "activated": {
        // The page's word, guarded where it opens: a draft opens its own view (armed for its first
        // moments, no focus, Delete behind ⋯ and confirmation), never C; a thread opens the list on it.
        if (status === "reviewing") return;
        const draft = drafts?.find((d) => d.id === report.id);
        if (draft) {
          if ((selection && composerHasOwnText) || cardHeld) return;
          const { x, y, width, height } = report.rect;
          const rect = { x: x + (frameBox?.left ?? 0), y: y + (frameBox?.top ?? 0), width, height };
          draftViewKey.current += 1;
          setSelection(null);
          setDraftView({ draftId: draft.id, rect, liveAnchor: captureAnchor?.(rect) ?? null, key: draftViewKey.current, fromPage: true });
          return;
        }
        openThreadFromFrame(report.id, inClient(report.rect, frameBox), frameBox?.focused);
        return;
      }
      case "anchored":
      case "tracked":
        commentsAnnotation(report, frameBox, marks);
        return;
      case "selectionTracked":
        commentsAnnotation(report, frameBox, marks);
        if (!selection?.writing || selection.place.type !== "annotation") return;
        selectionPlaces.set({ key: selection.key, report, frameBox });
        return;
      default:
        return;
    }
  }, [canComment, status, selection, composerHasOwnText, pickEnded, handleEscape, drafts, openThreadFromFrame, commentsAnnotation, marks, cardHeld, selectionPlaces, captureAnchor, ownDoc]);
  const openDraftView = useCallback((draftId: ArtifactCommentDraftId, rect: AnnotationRect, anchorEl?: Element | null) => {
    if (status === "reviewing") return;
    draftViewKey.current += 1;
    setSelection(null);
    closeCommentsCard();
    setDraftView({ draftId, rect, liveAnchor: captureAnchor?.(rect, anchorEl) ?? null, key: draftViewKey.current, fromPage: false });
  }, [status, closeCommentsCard, captureAnchor]);

  const value = useMemo<ArtifactReviewState>(() => ({
    status,
    drafts,
    draftCount,
    draftsFailed,
    reloadDrafts,
    canComment,
    draftsOffered,
    enterCommenting,
    done,
    leaveReview,
    reviewFocus,
    draftView,
    openDraftView,
    closeDraftView,
    selection,
    clearSelection,
    commentNow,
    commentSent,
    openFromPage,
    setComposerHasOwnText,
    addDraft,
    addDraftAt,
    addReplyDraft,
    updateDraft,
    removeDraft,
    sendDraft,
    discardAll,
    submit,
    submitting,
    problem,
    history: historyView,
    toggleFocus,
    handleEscape,
    selectionPlaces,
    frame: { marks, focusedMark, trackedMark, trackedSelection, annotating, onAnnotation, handle: frameHandle },
  }), [trackedSelection, selectionPlaces, status, drafts, draftCount, draftsFailed, reloadDrafts, submitting, historyView, toggleFocus, canComment, draftsOffered, enterCommenting, done, leaveReview, reviewFocus, draftView, openDraftView, closeDraftView, selection, clearSelection, commentNow, commentSent, openFromPage, trackedMark, setComposerHasOwnText, addDraft, addDraftAt, addReplyDraft, updateDraft, removeDraft, sendDraft, discardAll, submit, problem, handleEscape, marks, focusedMark, annotating, onAnnotation]);
  return <Context.Provider value={enabled ? value : null}>{children}</Context.Provider>;
}
