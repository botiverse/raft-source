import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent, SyntheticEvent } from "react";
// oxlint-disable-next-line react-doctor/no-flush-sync -- Tapping Comment on touch mounts and focuses the reply bar within the tap event so iOS Safari opens the keyboard + dictation at once (raft-design #1431).
import { createPortal, flushSync } from "react-dom";
import { useIntl } from "react-intl";
import { X } from "lucide-react";
import {
  ListRowDescription,
  Popover,
  PopoverContent,
  Separator,
  TextSelectionToolbar,
  TextSelectionToolbarButton,
  usePortalContainer,
} from "@botiverse/raft-ui";
import { AddCommentIcon } from "@botiverse/ricons";
import { CommentMarker, PopoverBody } from "@botiverse/raft-ui/wip";
import { focusField } from "@botiverse/porthole";
import type { AnnotationRect } from "@botiverse/porthole";
import type { ArtifactCommentId } from "@botiverse/raft-shared";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { isElementNode, isHTMLElementNode, useOwnerDocument } from "../../utils/ownerDocument";

import { PageText } from "./ArtifactActorParts";
import { selectionQuoteText } from "./artifactSelectionQuote";
import { ArtifactCardShell } from "./ArtifactCardShell";
import { isInputMethodKey } from "./artifactInputMethodKey";
import { useCardTabOut } from "./artifactCardTabOut";
import { useSoftKeyboardBox } from "./artifactSoftKeyboard";
import { anchorAt } from "./ArtifactCommentBubble";
import ArtifactCommentBox from "./ArtifactCommentBox";
import type { ArtifactCommentBoxKeep } from "./ArtifactCommentBox";
import { ArtifactComposeCard } from "./ArtifactComposeCard";
import { useArtifactComments } from "./ArtifactCommentsContext";
import type { SentFrom } from "./ArtifactCommentsContext";
import { useArtifactPhoneTalk } from "./artifactPhoneTalkContext";
import { TOUCH_QUERY, useArtifactReview } from "./ArtifactReviewContext";
import type { ArtifactReviewSelection } from "./ArtifactReviewContext";
import { composerPlace, EDGE_MARKER_PX, edgeMarkerPlace, sameRect, sheetLift } from "./artifactTrackedPlaces";
import type { PlaceStore, SelectionFollow } from "./artifactTrackedPlaces";
import { useArmed } from "./useArmed";
import { useDismissable } from "./useArtifactDismiss";
import { selectionSurface } from "./artifactDismissSurfaces";
import { useDraftOption } from "./useDraftOption";

// Comment mode's box at a selection or a picked block, and the Comment button before it
// (ArtifactReviewLayer and ArtifactTouchSelectionToolbar draw them; #proj-workspace:#148, #229, #423).

/** A selection's place, as a draft's anchor. */
const placeOf = (selection: ArtifactReviewSelection) => selection.place;

/** The frame's last word on where the open composer's selection is (`key`: its ArtifactReviewSelection's); null until it says, or for another. */
function useSelectionFollow(places: PlaceStore<SelectionFollow>, key: number | null): SelectionFollow | null {
  const read = useCallback(() => {
    const follow = places.get();
    return key !== null && follow?.key === key ? follow : null;
  }, [places, key]);
  return useSyncExternalStore(places.subscribe, read);
}

/**
 * The frame lifted by `px` (0: back in place), so what a phone's sheet or a touch selection's
 * keyboard-attached reply bar would cover is above it (`sheetLift`). The page can't be scrolled
 * from here, so its frame moves up, clipped by the frame's own region (never over the viewer's
 * header), until the sheet or bar goes.
 */
function liftFrame(box: HTMLElement, px: number) {
  box.style.transform = px > 0 ? `translateY(${-px}px)` : "";
  if (box.parentElement) box.parentElement.style.overflow = px > 0 ? "clip" : "";
}

/** How the composer at a selection was closed: by a press in the page (which takes no selection), or any other way. */
type ComposerClose = "page" | "raft";

/**
 * A touch selection's Comment button (#proj-workspace:#423, raft-design #1431), drawn in the text
 * column's foot beside `ArtifactReviewBar` (never anchored to the selection, where selection
 * handles and the system Copy/Look Up callout compete for room, and never a modal sheet whose
 * backdrop takes the touches the handles need). It shows as soon as there is a selection, stays
 * put while handles are dragged, and leaves when the selection does. Tapping Comment commits the
 * keyboard-attached reply bar (`SelectionBox`) with `flushSync` and focuses its `<textarea>` inside
 * the tap gesture so iOS Safari raises the keyboard and dictation in one tap.
 */
export function ArtifactTouchSelectionToolbar({ talkBar = false }: { talkBar?: boolean } = {}) {
  const { formatMessage } = useIntl();
  const review = useArtifactReview();
  const talk = useArtifactPhoneTalk();
  const touch = useMediaQuery(TOUCH_QUERY);
  const ownDoc = useOwnerDocument();
  const selection = review && review.status !== "reviewing" && !(review.selection?.writing ?? false) ? review.selection : null;
  const armed = useArmed(selection?.key ?? null);
  const pressCommentNow = useCallback(() => {
    if (!review) return;
    if (talk?.enabled) talk.reportTalkEvent("opened", "selection");
    flushSync(() => {
      review.commentNow();
    });
    if (!armed) {
      const input = ownDoc.querySelector<HTMLTextAreaElement>("[data-testid='artifact-review-composer'] textarea[data-testid='artifact-comment-input']");
      if (input) focusField(input);
    }
  }, [review, talk, armed, ownDoc]);
  const pressClearSelection = useCallback(() => {
    review?.commentSent();
  }, [review]);
  // On the phone talk-bar layout, ArtifactPhoneTalkBar keeps the talk bar visible and attaches
  // an inline single-line quote strip directly above it instead of this floating Comment pill (#proj-workspace:#460).
  if (!touch || !review || !selection || (talkBar && talk?.enabled)) return null;
  const label = formatMessage({ id: "artifacts.review.optionsLabel" });
  const reviewBarShown = !talkBar && review.draftsOffered && review.status !== "reviewing" && (review.status === "commenting" || review.draftCount > 0);
  return (
    <div
      className={`pointer-events-none absolute inset-x-0 z-float flex justify-center px-3 ${
        reviewBarShown
          ? "bottom-[calc(4rem+env(safe-area-inset-bottom))]"
          : "bottom-[max(1rem,calc(env(safe-area-inset-bottom)+0.5rem))]"
      }`}
    >
      <div
        role="group"
        aria-label={label}
        inert={armed || undefined}
        className="pointer-events-auto"
        data-testid="artifact-review-options"
        data-armed={armed || undefined}
        data-placement="column-bottom"
      >
        <TextSelectionToolbar aria-label={label}>
          <TextSelectionToolbarButton onClick={pressCommentNow} data-testid="artifact-review-comment-now">
            <AddCommentIcon />
            {formatMessage({ id: "artifacts.review.commentNow" })}
          </TextSelectionToolbarButton>
          <Separator orientation="vertical" className="mx-0.5 h-4 self-center" />
          <TextSelectionToolbarButton
            aria-label={formatMessage({ id: "artifacts.review.clearSelection" })}
            onClick={pressClearSelection}
            data-testid="artifact-review-clear-selection"
          >
            <X />
          </TextSelectionToolbarButton>
        </TextSelectionToolbar>
      </div>
    </div>
  );
}

/**
 * Where the composer follows its selection (#proj-workspace:#229, #423, Kirby; Porthole P138, P140;
 * raft-design #1431):
 * - With a pointer (`!touch`), beside the selection or the picked block as the page scrolls or
 *   reflows, armed again against presses each time it moves or shows again (`moved`: never `inert`
 *   then, so the person typing in it keeps the focus); out of view, hidden (its words and its
 *   focus kept) with a marker at the frame's edge that shows it there again. In the narrow layout
 *   with a mouse, pressing Comment opens the bottom sheet instead.
 * - On a touch screen (`touch`), a selection's Comment button is `ArtifactTouchSelectionToolbar`
 *   at the bottom of the column, and pressing Comment opens a compact one-line reply bar right on
 *   top of the soft keyboard (no title and no passage quote: the passage keeps its highlight in the
 *   page, with the frame lifted so it sits above the bar, and no scrim dimming it: `selection-bar`
 *   on the dismissal layer hears taps outside in Raft and in the page and keeps typed words as a
 *   draft). A picked block or `fromPage` keeps the bottom sheet (`ArtifactCardShell`).
 */
export function SelectionBox({ selection, phone, viewer }: { selection: ArtifactReviewSelection; phone: boolean; viewer: () => HTMLElement | null }) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const review = useArtifactReview()!;
  const comments = useArtifactComments();
  const touch = useMediaQuery(TOUCH_QUERY);
  const armed = useArmed(selection.key);
  const writing = selection.writing ?? false;
  // A picked element taller than half the frame: inside it, at a point (`composerPlace`, #proj-workspace:#315).
  const element = selection.place.type === "annotation" && selection.place.data.kind === "element";
  // The page's own button (comments.open): its suggested text, the page's until the person acts.
  const fromPage = selection.fromPage;
  const touchBar = touch && writing && !element && !fromPage;
  const liftsFrame = phone || touchBar;
  // The composer at a selection or a picked block follows it (`trackedSelection`, ArtifactReviewContext);
  // the one the page's own button opened at its place has nothing to follow.
  const followed = writing && selection.place.type === "annotation";
  const follow = useSelectionFollow(review.selectionPlaces, followed ? selection.key : null);
  const tracked = follow?.report ?? null;
  const attached = tracked?.state === "attached" ? tracked : null;
  const frameBox = follow?.frameBox ?? null;
  // Out of view: hidden, with a marker at the frame's edge; pressed, the composer shows at that edge
  // until its selection is in view again (`atEdge`).
  const edge = !liftsFrame && attached && !attached.inView && frameBox ? edgeMarkerPlace(attached, frameBox) : null;
  const [atEdge, setAtEdge] = useState(false);
  if (atEdge && edge === null) setAtEdge(false);
  const hidden = edge !== null && !atEdge;
  const place = liftsFrame ? null
    : attached?.inView ? composerPlace(attached, frameBox, { element, point: selection.point })
    : edge ? { x: edge.x, y: edge.y, width: EDGE_MARKER_PX, height: edge.edge === "top" ? 0 : EDGE_MARKER_PX }
    : null;
  // Where it is drawn (its last place while hidden), and the key of its last move or showing again,
  // which arms it against presses (THREAT_MODEL §6: it moves at the page's word). Only a real move:
  // the same place again changes nothing.
  // oxlint-disable-next-line react-doctor/no-derived-useState -- where the composer was last drawn and the move that put it there, adjusted during render as the frame's reports come (React's "adjusting state when a prop changes").
  const [moved, setMoved] = useState<{ rect: AnnotationRect | null; liveAnchor: typeof selection.liveAnchor; key: number | null; hidden: boolean }>({ rect: selection.rect, liveAnchor: selection.liveAnchor ?? null, key: null, hidden: false });
  if (hidden && !moved.hidden) setMoved({ ...moved, hidden: true });
  if (!hidden && place && (moved.hidden || !moved.rect || !sameRect(moved.rect, place))) {
    const nextLiveAnchor = selection.liveAnchor && frameBox
      ? { element: selection.liveAnchor.element, dx: place.x - frameBox.left, dy: place.y - frameBox.top }
      : selection.liveAnchor ?? null;
    setMoved({ rect: place, liveAnchor: nextLiveAnchor, key: (moved.key ?? 0) + 1, hidden: false });
  }
  const moveArmed = useArmed(moved.key);
  const shownRect = moved.rect ?? selection.rect;
  const shownLiveAnchor = moved.liveAnchor ?? selection.liveAnchor ?? null;
  const boundary = viewer();
  // The Comment button sits at the selection's end; the box opens under it, from the same corner.
  const anchor = useMemo(() => anchorAt(shownRect, shownLiveAnchor), [shownRect, shownLiveAnchor]);
  const { clearSelection, commentSent, setComposerHasOwnText, addDraft } = review;
  const label = formatMessage({ id: writing ? "artifacts.comments.boxLabel" : "artifacts.review.optionsLabel" });
  // Where in the page the reader was when they picked or selected it (Porthole P155 `selected.place`):
  // its file is the one the comment is on (a link in the page may have opened another of the set's).
  const selectedPlace = selection.pagePlace ?? null;
  const path = comments?.framePage.of(selectedPlace) ?? null;
  const mode = useMemo(() => ({ kind: "new" as const, target: { scope: "file" as const, path: path ?? "", anchor: selection.place }, replyTo: null }), [path, selection.place]);
  const pagePlace = useCallback(() => selectedPlace, [selectedPlace]);
  // Sent, the new thread's card opens where the composer is then (read as the answer comes); on a
  // touch selection's reply bar (`touchBar`), `revealSent` is null so the bar closes without
  // opening a sheet and the passage's highlight becomes its marker directly (raft-design #1431).
  const [sentFrom] = useState<SentFrom>(() => ({ rect: selection.rect, liveAnchor: selection.liveAnchor ?? null, bubbleKey: null }));
  useLayoutEffect(() => {
    // oxlint-disable-next-line react/immutability -- a holder kept for the composer's life (useState only gives it a stable identity; it has no setter and nothing renders from it), read when the send answers.
    sentFrom.rect = shownRect;
    // oxlint-disable-next-line react/immutability -- keep the captured live anchor in sync with shownRect for revealSent handoff.
    sentFrom.liveAnchor = shownLiveAnchor;
  }, [sentFrom, shownRect, shownLiveAnchor]);
  // Send posts it now; Save Draft keeps it with the others until they are sent together (the bar).
  // With drafts already waiting, Enter saves one more.
  const draftOption = useDraftOption(addDraft);
  const pageOpen = useMemo(() => (fromPage ? { draft: fromPage.draft, key: selection.key } : null), [fromPage, selection.key]);

  // Closing a followed composer (#proj-workspace:#229, Kirby): empty, it goes; with the person's
  // words (or an image), they are kept as a draft first, its marker in the page (Save Draft's own
  // path, `keep`), and the box's `onDone` closes it. Where no draft can be kept now (the cap), it
  // goes as before, its words kept on this device; a save that fails keeps it open, saying so.
  // Every close ends the follow, and all but a press in the page take the selection away
  // (ArtifactReviewContext `takeSelection`): the same for every outcome of a way of closing.
  const ownText = useRef(false);
  const onOwnText = useCallback((own: boolean) => {
    ownText.current = own;
    setComposerHasOwnText(own);
  }, [setComposerHasOwnText]);
  const keep = useRef<(() => Promise<ArtifactCommentBoxKeep>) | null>(null);
  const closedBy = useRef<ComposerClose>("raft");
  const closing = useRef(false);
  // The composer's own document: an object window's has its own focus (#337 PR3).
  const ownDoc = useOwnerDocument();
  const portalRoot = usePortalContainer() ?? ownDoc.body;
  const popup = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLElement | null>(null);
  const [sheet, setSheet] = useState<HTMLElement | null>(null);
  const bindSheet = useCallback((el: HTMLElement | null) => {
    sheetRef.current = el;
    setSheet(el);
  }, []);
  // Once: a close can come twice (its place gone as it is being dismissed).
  const finished = useRef(false);
  const finish = useCallback((by: ComposerClose) => {
    if (finished.current) return;
    finished.current = true;
    if (by === "page") clearSelection();
    else commentSent();
    if (touchBar && by !== "page") {
      queueMicrotask(() => {
        const active = ownDoc.activeElement;
        if (!active || active === ownDoc.body || sheetRef.current?.contains(active)) viewer()?.focus({ preventScroll: true });
      });
    }
  }, [clearSelection, commentSent, touchBar, ownDoc, viewer]);
  const onDone = useCallback(() => (followed ? finish(closedBy.current) : commentSent()), [followed, finish, commentSent]);
  const dismiss = useCallback(async (by: ComposerClose) => {
    if (closing.current) return;
    const keepNow = ownText.current ? keep.current : null;
    if (!keepNow) {
      finish(by);
      return;
    }
    closing.current = true;
    closedBy.current = by;
    const kept = await keepNow();
    closing.current = false;
    if (kept === "unavailable") finish(by);
    else if (kept !== "kept") closedBy.current = "raft";
  }, [finish]);
  const dismissHere = useCallback(() => { void dismiss("raft"); }, [dismiss]);
  // Its place gone from the page (the frame's word of its selection, `orphaned`: a re-render took
  // it out, a reload): it closes as on Esc, its words kept as a draft. Heard as the word comes.
  // (The store is told only of the open composer's selection, and each composer is its own mount.)
  const { selectionPlaces } = review;
  useEffect(() => {
    if (!followed) return;
    const heard = () => {
      if (selectionPlaces.get()?.report.state === "orphaned") void dismiss("raft");
    };
    return selectionPlaces.subscribe(heard);
  }, [followed, selectionPlaces, dismiss]);
  // On the dismissal layer while it is the box (artifactDismissLayer: a press outside, Esc, one card
  // at a time). A followed composer closes on a press with words too, as closing it keeps them as
  // a draft (`dismiss`), and on a press in the page. The one the page's button opened stays open
  // over typed words, closes on a press in the page while empty (the page reports its presses
  // itself, Porthole 0.20.0), and keeps the focus where the person had it (Tenny, #11389).
  const { change, signal } = useDismissable(writing, {
    surface: selectionSurface(phone, followed, touchBar),
    element: () => (liftsFrame ? sheet : popup.current),
    close: (by) => {
      if (followed) void dismiss(by === "externalPress" ? "page" : "raft");
      else clearSelection();
    },
  });

  // After the card's × (its words dropped, ArtifactComposeCard): closed otherwise, it keeps them.
  const closeCard = useCallback(() => {
    if (followed) finish("raft");
    else clearSelection();
  }, [followed, finish, clearSelection]);
  const close = useCallback((open: boolean, details?: { reason?: string; event?: Event }) => {
    if (open) return;
    // The Comment button (not the box yet) goes with any way out, as the selection it is for.
    if (!writing) {
      clearSelection();
      return;
    }
    // A press on its own marker at the frame's edge shows it: not a press outside it.
    const target = details?.event?.target;
    if (details?.reason === "outside-press" && isElementNode(target) && target.closest("[data-testid='artifact-review-composer-edge-popup']")) return;
    change(open, details);
  }, [writing, clearSelection, change]);
  // The box's Tab past its ends: as Esc, its words kept and the focus on the viewer (`finalFocus`).
  const tabOut = useCardTabOut(armed, followed ? dismissHere : clearSelection);
  const barKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    tabOut(event);
    if (event.defaultPrevented || isInputMethodKey(event) || event.key !== "Escape") return;
    event.stopPropagation();
    if (signal("escape", event.nativeEvent)) event.preventDefault();
  }, [tabOut, signal]);
  // Closed with focus in it (Esc, Tab out, a draft saved): focus goes to the viewer itself, whose next Esc
  // leaves B. Not Base UI's default, what had focus before it opened (or, for the viewer, its first
  // control): a header button focused as by the keyboard opens its tooltip, which takes that next
  // Esc for itself. Moved here, as Base UI would move it only to a tabbable element (the viewer is
  // not one). Focus elsewhere (the page, whose Esc closed the box) stays there.
  const finalFocus = useCallback(() => {
    const active = ownDoc.activeElement;
    // After React's commit, which would give focus back to what had it as it began (artifactDraftDelete).
    if (!active || active === ownDoc.body || active.closest("[data-testid='artifact-review-composer']")) queueMicrotask(() => viewer()?.focus({ preventScroll: true }));
    return false;
  }, [viewer, ownDoc]);

  // Hidden with the focus in it (visibility hidden may drop it to the body): back where it was when
  // it shows again, unless the person put the focus somewhere else meanwhile. Raft's own press on
  // the edge marker shows it with the focus in the box.
  const focusWhenShown = useRef<HTMLElement | null>(null);
  const markerPressed = useRef(false);
  useLayoutEffect(() => {
    const active = ownDoc.activeElement;
    if (hidden) {
      if (isHTMLElementNode(active) && popup.current?.contains(active)) focusWhenShown.current = active;
      return;
    }
    const back = focusWhenShown.current;
    const pressedMarker = markerPressed.current;
    focusWhenShown.current = null;
    markerPressed.current = false;
    if (back?.isConnected && (pressedMarker || !active || active === ownDoc.body || active === back)) back.focus({ preventScroll: true });
  }, [hidden, ownDoc]);
  const showAtEdge = useCallback(() => {
    markerPressed.current = true;
    focusWhenShown.current ??= popup.current?.querySelector<HTMLElement>("textarea") ?? null;
    setAtEdge(true);
  }, []);
  // Swallows a press while the composer has just moved at the page's word (`moveArmed`): it never
  // lands on what moved under the pointer. Keys stay the person's, in the box they are writing in.
  const guardPress = useCallback((event: SyntheticEvent) => {
    if (!moveArmed) return;
    event.preventDefault();
    event.stopPropagation();
  }, [moveArmed]);

  // On a phone (or a touch selection's reply bar), the frame lifted so the selection is above the
  // sheet or bar (`sheetLift`), as the page scrolls or reflows, the sheet or bar grows or shrinks,
  // or the keyboard comes and goes (the sheet or bar sits on it then); back in place once it goes.
  const frameRegion = comments?.frame.box ?? null;
  const lifted = useRef(0);
  const keyboard = useSoftKeyboardBox(liftsFrame && sheet !== null);
  const keyboardInset = keyboard?.inset ?? null;
  const [sheetHeight, setSheetHeight] = useState(0);
  useEffect(() => {
    if (!sheet || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setSheetHeight(sheet.offsetHeight));
    observer.observe(sheet);
    return () => observer.disconnect();
  }, [sheet]);
  useLayoutEffect(() => {
    const box = frameRegion?.current;
    if (!liftsFrame || !box || !sheet || !attached) {
      if (!liftsFrame && box && lifted.current > 0) {
        liftFrame(box, 0);
        lifted.current = 0;
      }
      return;
    }
    const frame = box.getBoundingClientRect();
    const top = frame.top + lifted.current;
    // With the keyboard up, from the edge the sheet or bar sits on (`bottom: keyboard.inset`), not the page's.
    const sheetTop = (keyboardInset === null ? document.documentElement.clientHeight : window.innerHeight - keyboardInset) - sheet.offsetHeight;
    const target = { top: attached.documentRect.y - attached.scroll.y, bottom: attached.documentRect.y + attached.documentRect.height - attached.scroll.y };
    const next = sheetLift(target, sheetTop - top, frame.height);
    if (next === lifted.current) return;
    lifted.current = next;
    liftFrame(box, next);
  }, [liftsFrame, sheet, attached, frameRegion, keyboardInset, sheetHeight]);
  useEffect(() => () => {
    const box = frameRegion?.current;
    if (box && lifted.current > 0) liftFrame(box, 0);
    lifted.current = 0;
  }, [frameRegion]);

  // The box: the person pointed here on purpose (the Comment button, a block picked), so focus
  // moves in (Porthole's focusField) once it is armed; never for the page's button. Sent, the card
  // goes and the new thread's card opens in its place, marked Sent (`revealSent`), except on the
  // touch reply bar where the passage's highlight becomes its marker directly. Made again only when
  // what is in it changes: a move re-places the card alone.
  const talk = useArtifactPhoneTalk();
  const onPosted = useCallback((comment: { id: ArtifactCommentId }) => {
    if (!talk?.enabled) return;
    talk.noteSentComment(comment.id);
    talk.reportTalkEvent("sent", "selection");
  }, [talk]);
  const autoFocusKey = armed || fromPage ? null : selection.key;
  const revealSent = touchBar ? null : sentFrom;
  const boxProps = useMemo(() => ({ mode, draftOption, pageOpen, autoFocusKey, onPosted: talk?.enabled ? onPosted : undefined, onDone, onOwnText, revealSent, keepRef: keep, pagePlace }), [mode, draftOption, pageOpen, autoFocusKey, talk?.enabled, onPosted, onDone, onOwnText, revealSent, pagePlace]);
  const box = useMemo(() => (writing && !touchBar ? (
    <ArtifactComposeCard
      place={placeOf(selection)}
      onClose={closeCard}
      testId="artifact-review-comment-box"
      placeTestId="artifact-review-quote"
      cancelTestId="artifact-review-comment-cancel"
      box={boxProps}
    />
  ) : null), [writing, touchBar, selection, closeCard, boxProps]);
  // The marker's place: a box of its width and no height at the edge, its popup under it from its start.
  const edgeX = edge?.x ?? 0;
  const edgeY = edge?.y ?? 0;
  const frameEl = selection.liveAnchor?.element ?? null;
  const frameLeft = frameBox?.left ?? null;
  const frameTop = frameBox?.top ?? null;
  const edgeAnchor = useMemo(() => anchorAt(
    { x: edgeX, y: edgeY, width: EDGE_MARKER_PX, height: 0 },
    frameEl && frameLeft !== null && frameTop !== null
      ? { element: frameEl, dx: edgeX - frameLeft, dy: edgeY - frameTop }
      : null,
  ), [edgeX, edgeY, frameEl, frameLeft, frameTop]);
  // Its own popover never closes itself: it is there exactly while the composer is hidden.
  const keepMarker = useCallback(() => {}, []);
  // One surface for both of its states (ArtifactCardShell), so on a desktop (or with a mouse in the
  // narrow layout) the Comment button becomes the box in place: the button is no card (`none`:
  // raft-ui's TextSelectionToolbar is its own surface), the box is the card (or on a phone, the sheet).
  const guarded = moveArmed ? guardPress : undefined;
  const sheetPart = useMemo(() => ({ ref: bindSheet }), [bindSheet]);
  const popoverPart = useMemo(() => ({
    ref: popup,
    anchor,
    side: "bottom" as const,
    align: writing ? "start" as const : "end" as const,
    collisionBoundary: boundary ?? undefined,
    finalFocus,
    "aria-label": writing ? label : undefined,
    inert: armed || undefined,
    onKeyDown: writing ? tabOut : undefined,
    onPointerDownCapture: guarded,
    onMouseDownCapture: guarded,
    onClickCapture: guarded,
  }), [anchor, writing, boundary, finalFocus, label, armed, tabOut, guarded]);
  const options = (
    <TextSelectionToolbar aria-label={label}>
      <TextSelectionToolbarButton onClick={review.commentNow} data-testid="artifact-review-comment-now">
        <AddCommentIcon />
        {formatMessage({ id: "artifacts.review.commentNow" })}
      </TextSelectionToolbarButton>
    </TextSelectionToolbar>
  );

  // On touch, `ArtifactTouchSelectionToolbar` in the column's foot renders the non-modal toolbar while selecting.
  if (touch && !writing) return null;

  if (touchBar) {
    const fromTalkBar = Boolean(talk?.enabled);
    // Phone talk bar is stationary and tapped intentionally so it focuses synchronously in the tap
    // gesture; tablet / desktop-mode touch selection toolbar still keeps the arming guard (#proj-workspace:#460).
    const barArmed = !fromTalkBar && armed;
    const quotePreview = fromTalkBar ? selectionQuoteText(selection.place, intl) : null;
    return createPortal(
      <div
        ref={bindSheet}
        role="group"
        aria-label={label}
        inert={barArmed || undefined}
        onKeyDown={barKeyDown}
        style={keyboard ? { bottom: `${keyboard.inset}px` } : undefined}
        className={`fixed inset-x-0 bottom-0 z-app border-t border-line-seam bg-layer-popover px-2.5 pt-2 text-foreground shadow-float ${
          keyboard ? "pb-2" : "pb-[max(0.5rem,env(safe-area-inset-bottom))]"
        }`}
        data-testid="artifact-review-composer"
        data-armed={barArmed || undefined}
        data-above-keyboard={keyboard !== null || undefined}
      >
        {quotePreview ? (
          <div
            className="-mx-2.5 -mt-2 mb-2 flex min-h-9 items-center gap-2 border-b border-line-seam bg-layer-card px-3 py-1"
            data-testid="artifact-review-composer-quote"
          >
            <span aria-hidden className="h-3.5 w-0.5 shrink-0 rounded-full bg-line-strong" />
            <ListRowDescription className="min-w-0 flex-1 truncate text-footnote">
              <PageText text={quotePreview} />
            </ListRowDescription>
          </div>
        ) : null}
        <ArtifactCommentBox {...boxProps} barClose={dismissHere} />
      </div>,
      portalRoot,
    );
  }

  return (
    <>
      <ArtifactCardShell
        phone={phone && writing}
        open
        onOpenChange={close}
        label={label}
        testId={writing ? "artifact-review-composer" : "artifact-review-options"}
        // Armed again each time it moves or shows again at the page's word (`moveArmed`): marked, never inert then.
        armed={armed || moveArmed}
        surface={box ? "padded" : "none"}
        // Hidden (its selection out of view): not drawn, but kept, words and all.
        hidden={hidden}
        sheet={sheetPart}
        popover={popoverPart}
      >
        {box ?? options}
      </ArtifactCardShell>
      {/* The composer's marker at the frame's edge while its selection is out of view (raft-ui's
          CommentMarker, dashed as a draft's: not posted yet), level with it across, in a raft-ui
          Popover of its own at that place (no surface: the marker is it). It takes no focus, so the
          composer's stays where it was; pressed, the composer shows there, its focus in the box. */}
      <Popover open={hidden} onOpenChange={keepMarker}>
        <PopoverContent
          anchor={edgeAnchor}
          side="bottom"
          align="start"
          sideOffset={0}
          initialFocus={false}
          finalFocus={false}
          aria-label={formatMessage({ id: "artifacts.review.composerOutOfView" })}
          className="min-w-0 overflow-visible bg-transparent p-0 shadow-none ring-0"
          data-testid="artifact-review-composer-edge-popup"
          data-edge={edge?.edge}
        >
          {/* The marker alone, no padding: it is the surface. raft-ui caps the popup, but the marker is far smaller than
              the cap, so nothing ever scrolls; the body's scroller stays overflow-visible so it doesn't clip the marker's
              ring. */}
          <PopoverBody className="p-0" scrollClassName="overflow-visible">
            <CommentMarker
              active
              aria-label={formatMessage({ id: "artifacts.review.composerOutOfView" })}
              onClick={showAtEdge}
              className="w-6 justify-center border-dashed ps-0 pe-0 data-active:ps-0 data-active:pe-0"
              data-testid="artifact-review-composer-edge"
            >
              <AddCommentIcon aria-hidden />
            </CommentMarker>
          </PopoverBody>
        </PopoverContent>
      </Popover>
    </>
  );
}
