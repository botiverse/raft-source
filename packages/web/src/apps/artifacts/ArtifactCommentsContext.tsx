import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { artifactFileType, currentTimeMs, isArtifactFramedKind, keepArtifactCommentPlace } from "@botiverse/raft-shared";
import type { ArtifactComment, ArtifactCommentId, ArtifactCommentPlace, ArtifactReviewId, ArtifactViewerData, ArtifactWebCommentsPage } from "@botiverse/raft-shared";
import type { AnnotationRect, AnnotationReport } from "@botiverse/porthole";
import type { PortholeFrameHandle } from "@botiverse/porthole/react";

import { artifactSource } from "./artifactSource";
import { useShownFile } from "./artifactShownFile";
import { useCommentBoxesAndPageOpens } from "./usePageOpenGate";
import type { PageCommentRequest } from "./artifactPageComments";
import { heldKeyboard } from "./artifactCardHold";
import { anchorOf, buildThreads, reopenedBy } from "./artifactComments";
import { commentMarks } from "./artifactCommentMarks";
import { useArtifactActivityRefresh } from "./useArtifactActivityRefresh";
import { useArtifactCommentReading } from "./useArtifactCommentReading";
import { useArtifactFramePage } from "./useArtifactFramePage";
import { useUnsentCommentOffer } from "./useUnsentCommentOffer";
import { followedPlace, inClient, sameRect, trackedPlaces } from "./artifactTrackedPlaces";
import type { FrameBox, TrackedPlace } from "./artifactTrackedPlaces";
import { useArtifactMargin } from "./useArtifactMargin";
import { landingStep } from "./artifactLandingPlace";
import type { ArtifactCommentsOpening } from "./artifactViewerStore";

export type { TrackedPlace } from "./artifactTrackedPlaces";

export type { ArtifactCommentBubble, ArtifactCommentsReview, ArtifactCommentTarget, ArtifactFrameLayer, LiveAnchorSpec, SentFrom, ShownReview } from "./artifactCommentsShapes";
import { captureLiveAnchor } from "./artifactCommentsShapes";
import type { ArtifactCommentBubble, ArtifactCommentsReview, ArtifactCommentTarget, ArtifactFrameLayer, SentFrom, ShownReview } from "./artifactCommentsShapes";
import { useReviewFilter } from "./artifactReviewFilter";
import { ArtifactCommentsContext as Context, useArtifactComments } from "./artifactCommentsContextRef";
import type { ArtifactCommentsState } from "./artifactCommentsContextRef";
import { useOwnerTimers } from "../../utils/ownerDocument";

export { followedPlace, inClient, useArtifactComments };
export type { ArtifactCommentsState, FrameBox };

/** How many comments the Artifact has: with earlier pages not loaded, the card's count; else what's loaded (placeholders don't count). */
export function commentCount(comments: ArtifactCommentsState): number {
  return comments.hasEarlier || !comments.comments ? comments.data.card.commentCount : comments.comments.filter((c) => !c.deletedAt).length;
}

/** Where the open thread card's mark is now, as the frame follows it; null until it moved (or none followed). */
export function useTrackedPlace(): TrackedPlace | null {
  const places = useContext(Context)?.trackedPlaces ?? null;
  const subscribe = useCallback((listener: () => void) => places?.subscribe(listener) ?? (() => {}), [places]);
  return useSyncExternalStore(subscribe, () => places?.get() ?? null);
}

/** Replays a captured comments context value into a workspace tab slot without remounting or portaling. */
export function ArtifactCommentsContextReplay({ value, children }: { value: ArtifactCommentsState | null; children: ReactNode }) {
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

interface Loaded {
  id: string;
  comments: ArtifactComment[] | null;
  olderCursor: string | null;
  failed: boolean;
  loadingEarlier: boolean;
  earlierFailed: boolean;
  /** The review shown, as this load found it; null when none was asked for. */
  shownReview: ShownReview | null;
}

/**
 * How long a landing waits at most for the frame to say where its marker is (a slow page, Remy
 * #proj-workspace:d03c42a0): then the list on it instead. A frame that failed shows the list at once.
 */
export const LANDING_FRAME_CAP_MS = 15_000;

/** The pages of one review's comments a viewer loads at most (a review is at most 50 drafts and a summary: two). */
const REVIEW_PAGES = 3;

/**
 * One review's comments, every page of it (up to REVIEW_PAGES), oldest first, its summary the
 * page's `review.body` (never in the list); `missing` when the page's `review` is null (not a
 * review of this Artifact), `failed` when it couldn't be read.
 */
async function reviewCommentsOf(id: ArtifactViewerData["card"]["id"], review: ArtifactReviewId): Promise<{ shown: ShownReview; comments: ArtifactComment[] }> {
  try {
    let page = await artifactSource().getComments(id, { review });
    if (!page.review) return { shown: { status: "missing" }, comments: [] };
    const info = page.review;
    const all = [...page.comments];
    for (let n = 1; n < REVIEW_PAGES && page.olderCursor; n += 1) {
      page = await artifactSource().getComments(id, { review, before: page.olderCursor });
      all.unshift(...page.comments);
    }
    return { shown: { status: "ok", review: info, commentIds: new Set(all.map((c) => c.id)) }, comments: all };
  } catch {
    return { shown: { status: "failed" }, comments: [] };
  }
}

/** The thread a comment is in (its root's id, as buildThreads makes them), or null when it isn't loaded. */
export function threadOfComment(comments: readonly ArtifactComment[], id: ArtifactCommentId, parentsMayBeOlder: boolean): ArtifactCommentId | null {
  if (!comments.some((c) => c.id === id)) return null;
  return buildThreads(comments, { parentsMayBeOlder }).find((t) => t.root?.id === id || t.replies.some((c) => c.id === id))?.id ?? null;
}

/** The newest page with a review's comments in it (each once), oldest first. */
function withReview(page: ArtifactComment[], review: ArtifactComment[]): ArtifactComment[] {
  const seen = new Set(page.map((c) => c.id));
  return [...page, ...review.filter((c) => !seen.has(c.id))].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

type NewestAnswer = [ArtifactWebCommentsPage, Awaited<ReturnType<typeof reviewCommentsOf>> | null];

/** The newest page, and the review shown's comments with it. */
function readNewest(id: ArtifactViewerData["card"]["id"], review: ArtifactReviewId | null): Promise<NewestAnswer> {
  return Promise.all([artifactSource().getComments(id), review ? reviewCommentsOf(id, review) : null]);
}

/**
 * What is loaded once the newest page answered (again: new activity, a landing, `reload`). Within
 * the time the page covers, the server's answer stands (a comment deleted since goes); before it,
 * what is loaded stays, and Load earlier goes on where it was. A page that doesn't reach what is
 * loaded (more than a page came meanwhile) replaces it, Load earlier going on from its cursor; so
 * does a first answer, and one that is every comment.
 */
function withNewest(prev: Loaded | null, id: string, [page, reviewed]: NewestAnswer): Loaded {
  const from = page.olderCursor === null ? undefined : page.comments[0]?.createdAt;
  const before = prev?.id === id && prev.comments && from !== undefined && prev.comments.some((c) => c.createdAt >= from)
    ? prev.comments.filter((c) => c.createdAt <= from)
    : null;
  const shownReview = reviewed?.shown ?? null;
  if (!prev || !before) return { id, comments: withReview(page.comments, reviewed?.comments ?? []), olderCursor: page.olderCursor, failed: false, loadingEarlier: false, earlierFailed: false, shownReview };
  return { ...prev, comments: withReview(withReview(page.comments, before), reviewed?.comments ?? []), failed: false, shownReview };
}

export function ArtifactCommentsProvider({ data, review = null, landOn: landOnRow = null, landSeq = 0, listOn = null, children }: {
  data: ArtifactViewerData;
  /** At a review (its Activity row): the list opens on its comments alone, until its `onShowAll`. */
  review?: ArtifactCommentsReview | null;
  /**
   * The comment to land on (a comment's Activity row, #proj-workspace:#82): once the list has
   * loaded with it, its thread is the one being read, so the page marks its passage as active and
   * an HTML page brings it into view (Porthole's `focusedAnnotation`). The comment list stays as
   * it was (bubble mode: the side panel is for Show All Comments only). Not in the newest page:
   * nothing to land on.
   */
  landOn?: ArtifactCommentId | null;
  /** Bumped on tab re-open (`TabState.openSeq`) so opening the same `landOn` comment again re-lands. */
  landSeq?: number;
  /**
   * Opened on its comments (a message card's count, or a card with new comments): the list opens,
   * once per opening (a new object), on the thread of its first new comment (`at`) when there is
   * one, landed as `landOn` is but in the list rather than in a bubble.
   */
  listOn?: ArtifactCommentsOpening | null;
  children: ReactNode;
}) {
  const landOn = landOnRow ?? listOn?.at ?? null;
  const landsInList = landOnRow === null && landOn !== null;
  const id = data.card.id;
  // Loaded per Artifact: a list for another id (or none yet) reads as loading.
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const current = loaded?.id === id ? loaded : null;
  const comments = current?.comments ?? null;
  const failed = current?.failed ?? false;
  const olderCursor = current?.olderCursor ?? null;
  const loadingEarlier = current?.loadingEarlier ?? false;
  const earlierFailed = current?.earlierFailed ?? false;
  const setComments = useCallback((update: (list: ArtifactComment[] | null) => ArtifactComment[]) => {
    setLoaded((value) => (value && value.id === id ? { ...value, comments: update(value.comments) } : value));
  }, [id]);
  const reviewShown = review && review.shown !== false ? review.id : null;
  const shownReview = reviewShown !== null ? current?.shownReview ?? null : null;
  const onShowAll = review?.onShowAll;
  const showAllComments = useCallback(() => onShowAll?.(), [onShowAll]);
  const reviewFilter = useReviewFilter(review, reviewShown, shownReview);
  // The list's own state; `setPanelOpen` below is the person's (it ends a landing still waiting).
  const [panelOpen, setPanelOpenState] = useState(reviewShown !== null || listOn !== null);
  // Opened on its comments again (the card clicked again while it is open): the list opens again.
  // oxlint-disable-next-line react-doctor/no-derived-useState -- the opening the list was last opened for, to open it during render when another comes (React's "adjusting state when a prop changes").
  const [listOpenedFor, setListOpenedFor] = useState(listOn);
  if (listOpenedFor !== listOn) {
    setListOpenedFor(listOn);
    if (listOn !== null) setPanelOpenState(true);
  }
  // Another review asked for (another row of this Artifact): the list opens on it.
  // oxlint-disable-next-line react-doctor/no-derived-useState -- the review the panel was opened for, to open it during render when another is asked for (React's "adjusting state when a prop changes").
  const [openedFor, setOpenedFor] = useState(reviewShown);
  if (openedFor !== reviewShown) {
    setOpenedFor(reviewShown);
    if (reviewShown !== null) setPanelOpenState(true);
  }
  const [activeThread, setActiveThread] = useState<{ id: ArtifactCommentId; fromFrame: number | null; inFrame?: boolean } | null>(null);
  const activeThreadId = activeThread?.id ?? null;
  const threadFromFrame = activeThread?.fromFrame ?? null;
  const setActiveThreadRaft = useCallback((next: ArtifactCommentId | null) => setActiveThread(next === null ? null : { id: next, fromFrame: null }), []);
  const [hoveredThreadId, setHoveredThreadId] = useState<ArtifactCommentId | null>(null);
  const [shellUnits, setShellUnits] = useState<ArtifactCommentsState["shellUnits"]>(null);
  const [bubble, setBubble] = useState<ArtifactCommentBubble | null>(null);
  // A landed thread whose bubble waits for where its marker is: the frame's (its `anchored`) or a
  // text or csv file's (ArtifactShellComments); `listShown` once the list stands in for it (the frame failed).
  const [landingBubble, setLandingBubble] = useState<{ id: ArtifactCommentId; where: "frame" | "shell"; listShown?: boolean; tries?: number } | null>(null);
  // The person's own acts on the threads end a landing still waiting (its card would open over what
  // they chose): the list opened or closed, another thread picked (the landed one again keeps it:
  // the list focusing its card), a marker or a selection's Comment pressed (below).
  // The comment just sent that the list was opened on (`revealSent`), marked sent while it stays open.
  const [listSentId, setSentId] = useState<ArtifactCommentId | null>(null);
  const setPanelOpen = useCallback((open: boolean) => {
    setLandingBubble(null);
    setPanelOpenState(open);
    if (!open) setSentId(null);
  }, []);
  const setActiveThreadId = useCallback((next: ArtifactCommentId | null) => {
    setLandingBubble((current) => (current && current.id !== next ? null : current));
    setActiveThreadRaft(next);
  }, [setActiveThreadRaft]);
  // The framed page failed or fell back (ArtifactFrame): no `anchored` comes until it is back.
  const [frameDown, setFrameDown] = useState(false);
  const frameFailed = useCallback((failed: boolean) => setFrameDown(failed), []);
  const [pageShown, setPageShown] = useState(false);
  const pageLoaded = useCallback((loaded: boolean) => setPageShown(loaded), []);
  // A landing waiting on a frame that failed: the list on its comment meanwhile (React's "adjusting
  // state": set before the page draws), still waiting in case the frame says where after all.
  if (landingBubble?.where === "frame" && !landingBubble.listShown && frameDown) {
    setLandingBubble({ ...landingBubble, listShown: true });
    setPanelOpenState(true);
  }
  // Another version shown (the version history): a comment started on the last one, its lines
  // and the thread read in its page belong to that version; the list itself is every version's.
  // oxlint-disable-next-line react-doctor/no-derived-useState -- the version the state below was made on, to reset it during render when it changes (React's "adjusting state when a prop changes").
  const [shownVersion, setShownVersion] = useState(data.card.version);
  if (shownVersion !== data.card.version) {
    setShownVersion(data.card.version);
    setBubble(null);
    setLandingBubble(null);
    setShellUnits(null);
    setActiveThreadRaft(null);
    setHoveredThreadId(null);
    setSentId(null);
  }
  // Landing (`landOn`): once per comment asked for, when the list has loaded (React's "adjusting
  // state when a prop changes": the thread is read from the loaded list, set before the page draws).
  // A comment the list doesn't have (posted since it loaded: a row opened again) loads the newest
  // page again once, `waiting` on the list it wasn't in, and lands in that answer.
  // oxlint-disable-next-line react-doctor/no-derived-useState -- the comment last landed on (or given up on), so each one asked for lands once.
  const [landing, setLanding] = useState<{ asked: ArtifactCommentId; seq: number; landed: boolean; waiting?: Loaded } | null>(null);
  const shownFile = useShownFile(data), shownPath = shownFile.file?.path ?? null;
  const framePage = useArtifactFramePage(data, shownPath), framePath = framePage.path, commentPath = framePage.of(null);
  const [loads, setLoads] = useState(0);
  if (landOn !== null && current !== null && comments !== null && (landing?.asked !== landOn || landing?.seq !== landSeq || (landing.waiting && landing.waiting !== current))) {
    const thread = threadOfComment(comments, landOn, olderCursor !== null);
    const reloading = thread === null && (landing?.asked !== landOn || landing?.seq !== landSeq);
    setLanding({ asked: landOn, seq: landSeq, landed: thread !== null, ...(reloading ? { waiting: current } : {}) });
    if (reloading) setLoads((n) => n + 1);
    if (thread !== null) {
      setActiveThreadRaft(thread);
      // Its bubble, where its marker is; with no marker (resolved, #249), or opened on its comments, the list on it.
      const root = comments.find((c) => c.id === thread);
      const anchor = root ? anchorOf(root) : null;
      const onShown = !landsInList && !root?.resolvedAt && root?.target.scope === "file" && root.target.path === framePath;
      if (onShown && anchor?.type === "annotation" && isArtifactFramedKind(data.card.kind)) setLandingBubble({ id: thread, where: "frame" });
      else if (onShown && (anchor?.type === "lines" || anchor?.type === "csv-rows")) setLandingBubble({ id: thread, where: "shell" });
      else setPanelOpenState(true);
    }
  }
  const landedOn = landOn !== null && landing?.asked === landOn && landing.landed ? landOn : null;
  const viewer = data.viewer;
  const { readMark, markPlaces, placesKnown, notePlaces } = useArtifactCommentReading({ id, version: data.card.version, atOpen: data.unseenAtOpen, comments, viewer, panelOpen, shownPath: framePath, listAt: listOn?.at ?? null });

  // The newest page first (contract #10877); earlier pages on request; again on `reload` (withNewest).
  // A list on screen stays as it is when a read again fails.
  const reload = useCallback(() => setLoads((n) => n + 1), []);
  // The person's own sends, edits and deletes here, counted (their own events aren't pushed back):
  // a newest page read before one would undo it, so it is read again. A read answered after a later
  // one was applied is dropped (the first load, `reload` and new activity race).
  const writes = useRef(0);
  const reads = useRef({ issued: 0, applied: 0 });
  const readSettled = useCallback(async (): Promise<NewestAnswer | null> => {
    reads.current.issued += 1;
    const issued = reads.current.issued;
    for (;;) {
      const at = writes.current;
      const answer = await readNewest(id, reviewShown);
      if (issued < reads.current.applied) return null;
      if (writes.current === at) {
        reads.current.applied = issued;
        return answer;
      }
    }
  }, [id, reviewShown]);
  useEffect(() => {
    let cancelled = false;
    readSettled().then(
      (answer) => { if (!cancelled && answer) setLoaded((prev) => withNewest(prev, id, answer)); },
      () => {
        if (!cancelled) setLoaded((prev) => (prev?.id === id && prev.comments ? prev : { id, comments: null, olderCursor: null, failed: true, loadingEarlier: false, earlierFailed: false, shownReview: null }));
      },
    );
    return () => { cancelled = true; };
  }, [id, loads, readSettled]);
  // And on new activity on the Artifact, into what is loaded (not a first load still on its way);
  // a failure leaves it as it is.
  const refresh = useCallback(() => readSettled().then(
    (answer) => { if (answer) setLoaded((prev) => (prev?.id === id ? withNewest(prev, id, answer) : prev)); },
    () => {},
  ), [id, readSettled]);

  const loadEarlier = useCallback(() => {
    if (!olderCursor || loadingEarlier) return;
    setLoaded((value) => (value && value.id === id ? { ...value, loadingEarlier: true, earlierFailed: false } : value));
    artifactSource().getComments(id, { before: olderCursor }).then(
      (page) => setLoaded((value) => (value && value.id === id
        ? { ...value, comments: withReview(page.comments, value.comments ?? []), olderCursor: page.olderCursor, loadingEarlier: false }
        : value)),
      () => setLoaded((value) => (value && value.id === id ? { ...value, loadingEarlier: false, earlierFailed: true } : value)),
    );
  }, [id, olderCursor, loadingEarlier]);

  // The posted threads' marks in a framed page (comment mode adds the drafts' on top); in a margin
  // (#152, a Markdown file's only), no counts.
  const { margin, onReport: marginReport } = useArtifactMargin(shownFile.entry && shownPath !== null && artifactFileType(shownPath).kind === "markdown");
  const marginShown = margin.shown;
  const marks = useMemo(
    () => commentMarks(comments, null, framePath, { parentsMayBeOlder: olderCursor !== null, margin: marginShown }),
    [comments, framePath, olderCursor, marginShown],
  );
  const frameActivations = useRef(0);
  const frameHost = useRef<HTMLDivElement | null>(null);
  const openThreadFromFrame = useCallback((reported: string, rect: AnnotationRect | null, focusedFrame: HTMLIFrameElement | null = null) => {
    // The page's word: only a thread it was given a mark for (its root, loaded), else nothing.
    const root = marks.some((m) => m.id === reported) ? comments?.find((c) => c.id === reported) : undefined;
    if (!root) return false;
    frameActivations.current += 1;
    setLandingBubble(null);
    if (panelOpen || !rect) {
      // One list at a time: the open list takes it (scrolled to, not focused, armed).
      setActiveThread({ id: root.id, fromFrame: frameActivations.current, inFrame: true });
      setPanelOpenState(true);
      return true;
    }
    setActiveThread({ id: root.id, fromFrame: null, inFrame: true });
    const key = frameActivations.current;
    // A margin's card takes no focus. Held, a report finding the focus in the card itself carries the
    // hold on, to any thread; else a card keeps what it was opened with.
    setBubble((current) => ({
      kind: "thread", threadId: root.id, rect, liveAnchor: captureLiveAnchor(rect, frameHost.current), key, fromFrame: true, pinned: false,
      keyboard: focusedFrame && !marginShown ? { frame: focusedFrame, at: key, held: true } : heldKeyboard(current) ?? (current?.kind === "thread" && current.threadId === root.id ? current.keyboard : null),
    }));
    return true;
  }, [marks, comments, panelOpen, marginShown]);
  const bubbleKeys = useRef(0);
  const openThreadBubble = useCallback((threadId: ArtifactCommentId, rect: AnnotationRect, anchorEl?: Element | null) => {
    bubbleKeys.current += 1;
    setLandingBubble(null);
    setActiveThread({ id: threadId, fromFrame: null });
    setBubble({ kind: "thread", threadId, rect, liveAnchor: captureLiveAnchor(rect, anchorEl ?? frameHost.current), key: -bubbleKeys.current, fromFrame: false, pinned: true });
  }, []);
  const openThreadInList = useCallback((threadId: ArtifactCommentId) => {
    setLandingBubble(null);
    setBubble(null); // Raft's own, so the list focuses it. All of them: it may not be in a review's alone.
    setActiveThread({ id: threadId, fromFrame: null });
    setPanelOpenState(true);
    if (reviewShown !== null) onShowAll?.();
  }, [reviewShown, onShowAll]);
  const composeAt = useCallback((target: ArtifactCommentTarget, rect: AnnotationRect | null, anchorEl?: Element | null) => {
    bubbleKeys.current += 1;
    setLandingBubble(null);
    setActiveThread(null);
    setBubble({ kind: "compose", target, rect, liveAnchor: captureLiveAnchor(rect, anchorEl ?? frameHost.current), key: -bubbleKeys.current, fromPage: null });
  }, []);
  const closeBubble = useCallback(() => {
    setBubble((current) => {
      // The passage the bubble was open for is no longer the one being read.
      if (current?.kind === "thread") setActiveThread((active) => (active?.id === current.threadId && active.fromFrame === null ? null : active));
      return null;
    });
  }, []);
  // Where the open card's mark moved to (`tracked`): the card alone reads it (useTrackedPlace).
  const [places] = useState(trackedPlaces);
  // Pressed in: the person's from now on, kept where it is (where the frame last moved it). Only a
  // press lifts a hold: the focus coming in can be a Tab the page asked for (artifactCardHold).
  const pin = useCallback((pressed: boolean) => setBubble((current) => {
    if (current?.kind !== "thread") return current;
    const keyboard = pressed && current.keyboard?.held ? { ...current.keyboard, held: false } : current.keyboard;
    if (current.pinned && keyboard === current.keyboard) return current;
    const moved = places.get();
    const useMoved = moved?.threadId === current.threadId && moved.key > current.key;
    return { ...current, keyboard, pinned: true, rect: useMoved ? moved.rect : current.rect, liveAnchor: useMoved ? moved.liveAnchor : current.liveAnchor };
  }), [places]);
  const pinBubble = useCallback(() => pin(true), [pin]);
  const keepBubble = useCallback(() => pin(false), [pin]);

  const composerHasOwnText = useRef(false);
  const setComposerHasOwnText = useCallback((own: boolean) => { composerHasOwnText.current = own; }, []);
  const { reportBox, holdsOwnWords, boxEngaged, cardBoxBusy, askPageOpen } = useCommentBoxesAndPageOpens();
  const canComment = data.capabilities.comment;
  const openUnsentCard = useCallback((target: ArtifactCommentTarget, rect: AnnotationRect, anchorEl?: Element | null) => {
    const key = -(bubbleKeys.current += 1);
    setBubble((current) => current ?? { kind: "compose", target, rect, liveAnchor: captureLiveAnchor(rect, anchorEl ?? frameHost.current), key, fromPage: null, restored: true }); // never over another card
  }, []);
  const { unsentAt, reopenUnsent, unsentForList } = useUnsentCommentOffer({
    id, kind: data.card.kind, shownPath, canComment, held: landOn !== null || reviewShown !== null, openCard: openUnsentCard, openList: setPanelOpenState,
  });
  // A place the person chose (a selection's Comment) and hasn't sent to yet: the page may not move it.
  const placeChosen = bubble?.kind === "compose" && bubble.fromPage === null;
  const pageBoxOpen = bubble?.kind === "compose" && bubble.fromPage !== null; // its next open moves it: no close by the person
  const cardHeld = heldKeyboard(bubble) !== null;
  const openFromPage = useCallback((request: PageCommentRequest, frameRect: AnnotationRect | null = null) => {
    // Never over the person's words, and never moving a place they chose (Porthole 0.13: answer false).
    if (!canComment || !commentPath || composerHasOwnText.current || placeChosen || cardHeld) return false;
    if (!askPageOpen(pageBoxOpen)) return false;
    const target: ArtifactCommentTarget = { scope: "file", path: commentPath, anchor: { type: "page", data: request.anchor } };
    frameActivations.current += 1;
    // Beside the frame's top (Porthole: beside the frame rather than over the page's place).
    const rect = frameRect ? { x: frameRect.x + frameRect.width / 2, y: frameRect.y, width: 0, height: 0 } : null;
    setActiveThread(null);
    setBubble({ kind: "compose", target, rect, liveAnchor: captureLiveAnchor(rect, frameHost.current), key: frameActivations.current, fromPage: { draft: request.draft } });
    return true;
  }, [canComment, commentPath, placeChosen, cardHeld, pageBoxOpen, askPageOpen]);
  const added = useCallback((comment: ArtifactComment) => {
    writes.current += 1;
    // A refresh sent after the comment was saved may have brought it already: once. A reply reopens its thread (#249).
    setComments((list) => (list?.some((c) => c.id === comment.id) ? list : [...reopenedBy(list ?? [], comment), comment]));
  }, [setComments]);
  // What is open now, for a send answered later: the box that sent may have rendered before a
  // marker was pressed meanwhile, or be gone with its card.
  const open = useRef({ bubble, panelOpen });
  open.current = { bubble, panelOpen };
  const revealSent = useCallback((comment: ArtifactComment, from: SentFrom | null = null) => {
    added(comment);
    // Its thread, as the list builds them: itself, or for a reply its root's.
    const thread = comment.replyTo ? threadOfComment([...(comments ?? []), comment], comment.id, olderCursor !== null) ?? comment.id : comment.id;
    setLandingBubble(null);
    setActiveThread({ id: thread, fromFrame: null });
    // At a place a marker shows, its card where the card it was written in was: only in place of
    // that card (or none), never over another (a marker's thread pressed while it was sent) or the
    // open list, which takes it as it takes a marker's press.
    const now = open.current;
    const place = anchorOf(comment)?.type;
    const inPlace = now.bubble === null || (now.bubble.kind === "compose" && now.bubble.key === from?.bubbleKey);
    if (from?.rect && place && place !== "page" && inPlace && !now.panelOpen) {
      bubbleKeys.current += 1;
      setSentId(null);
      setBubble({ kind: "thread", threadId: thread, rect: from.rect, liveAnchor: from.liveAnchor ?? null, key: -bubbleKeys.current, fromFrame: false, pinned: true, sent: comment.id });
      return;
    }
    if (from?.bubbleKey != null) setBubble((current) => (current?.kind === "compose" && current.key === from.bubbleKey ? null : current));
    setSentId(comment.id);
    setPanelOpenState(true);
  }, [added, comments, olderCursor]);
  const replaced = useCallback((comment: ArtifactComment) => {
    writes.current += 1;
    setComments((list) => (list ?? []).map((c) => (c.id === comment.id ? comment : c)));
  }, [setComments]);
  // A deleted comment with replies stays as a placeholder for them; without, it's gone (as the server keeps it).
  const removeComment = useCallback((commentId: ArtifactCommentId) => setComments((list) => {
    const all = list ?? [];
    if (!all.some((c) => c.replyTo === commentId)) return all.filter((c) => c.id !== commentId);
    const now = new Date(currentTimeMs()).toISOString();
    return all.map((c) => (c.id === commentId ? { ...c, body: [], deletedAt: c.deletedAt ?? now } : c));
  }), [setComments]);
  const removed = useCallback((commentId: ArtifactCommentId) => {
    writes.current += 1;
    // A thread's card goes with its thread (its root deleted with no replies left under it).
    if (!comments?.some((c) => c.replyTo === commentId)) setBubble((current) => (current?.kind === "thread" && current.threadId === commentId ? null : current));
    removeComment(commentId);
  }, [comments, removeComment]);

  // The comments on screen, for reading the Activity row: the open list's (a review's alone while it
  // shows one), else the open card's thread.
  const shown = useMemo(() => {
    if (!comments) return new Set<ArtifactCommentId>();
    if (panelOpen) return new Set((reviewShown ? (shownReview?.status === "ok" ? comments.filter((c) => shownReview.commentIds.has(c.id)) : []) : comments).map((c) => c.id));
    const thread = bubble?.kind === "thread" ? buildThreads(comments, { parentsMayBeOlder: olderCursor !== null }).find((t) => t.id === bubble.threadId) : undefined;
    return new Set(thread ? [...(thread.root ? [thread.root.id] : []), ...thread.replies.map((c) => c.id)] : []);
  }, [comments, panelOpen, reviewShown, shownReview, bubble, olderCursor]);
  useArtifactActivityRefresh(data.card, refresh, shown);

  // Only Raft-side jumps (the list, a margin card, a landing; `refocus` bumps `focusKey`) ask the frame to scroll (`focusedAnnotation`); a marker clicked in the frame (`inFrame`) stays under the pointer (#404).
  const [focusKey, setFocusKey] = useState(0);
  const focusedId = activeThread && !activeThread.inFrame && marks.some((m) => m.id === activeThread.id) ? activeThread.id : null;
  const focusedMark = useMemo(() => (focusedId && focusKey > 0 ? { id: focusedId, key: focusKey } : focusedId), [focusedId, focusKey]);
  // A landing's bubble, once its mark's place is known (null: no mark found, the list instead,
  // unless the list already stood in for it). Not a person's press on it, so it takes no focus, as
  // a frame-opened one. Only while the person is still on that thread, and never over a list they
  // opened; late, after the list stood in for it (a failed frame back), that list closes (one at a
  // time, as a marker's press while the list is open).
  const landBubble = useCallback((rect: AnnotationRect | null, anchorEl?: Element | null) => {
    if (!landingBubble) return;
    setLandingBubble(null);
    if (!rect) {
      if (!landingBubble.listShown) setPanelOpenState(true);
      return;
    }
    if (activeThreadId !== null && activeThreadId !== landingBubble.id) return;
    if (panelOpen) {
      if (!landingBubble.listShown) return;
      setPanelOpenState(false);
    }
    frameActivations.current += 1;
    const key = frameActivations.current;
    setBubble((current) => ({ kind: "thread", threadId: landingBubble.id, rect, liveAnchor: captureLiveAnchor(rect, anchorEl ?? frameHost.current), key, fromFrame: true, pinned: false, keyboard: heldKeyboard(current) }));
  }, [landingBubble, activeThreadId, panelOpen]);
  const bubbleThread = bubble?.kind === "thread" && !bubble.pinned ? bubble.threadId : null;
  const bubbleRect = bubble?.kind === "thread" ? bubble.rect : null;
  // The frame follows the open card's mark (`trackedAnnotation`) while the person hasn't pressed in
  // it; only a mark the frame shows (Porthole refuses another id). A new card, or none, starts over.
  // In the margin the frame follows the margin's reference mark instead (ArtifactFrame reads it).
  const trackedMark = !marginShown && bubbleThread !== null && marks.some((m) => m.id === bubbleThread) ? bubbleThread : null;
  const bubbleKey = bubble?.kind === "thread" ? bubble.key : null;
  // The followed mark's box when the open card opened (`base`, for the card of `key`) and as last
  // reported (`last`): the card moves by the difference, from where it opened.
  const following = useRef<{ key: number; base: AnnotationRect; last: AnnotationRect } | null>(null);
  useEffect(() => () => {
    places.set(null);
    following.current = null;
  }, [places, trackedMark]);
  const onAnnotation = useCallback((report: AnnotationReport, frameBox: FrameBox | null, shownMarks: readonly { id: string }[] = marks) => {
    notePlaces(report);
    if (report.type === "activated") {
      openThreadFromFrame(report.id, inClient(report.rect, frameBox));
      return;
    }
    if (marginReport(report, frameBox, shownMarks)) return;
    if (report.type === "tracked") {
      // The followed mark moved (the page's word, a hint; clamped to the frame). Its box is the
      // whole mark's (a passage), not the marker the card opened beside: the card stays beside
      // where it opened and moves as the mark does, within the frame, armed again. The first box
      // after it opened (the frame reports one at once when asked to follow) is where the mark was
      // then; a card opened again on the mark already followed starts from its last box.
      if (report.id !== trackedMark || bubbleThread === null || !bubbleRect || bubbleKey === null) return;
      const mark = inClient(report.rect, frameBox);
      const was = following.current;
      if (was === null || was.key !== bubbleKey) {
        following.current = { key: bubbleKey, base: was?.last ?? mark, last: mark };
        if (was === null) return;
      } else {
        following.current = { ...was, last: mark };
      }
      const rect = followedPlace(bubbleRect, following.current.base, mark, frameBox);
      // Only a real move: the same place again changes nothing.
      const placed = places.get();
      const last = placed && placed.key > bubbleKey ? placed.rect : bubbleRect;
      if (sameRect(last, rect)) return;
      frameActivations.current += 1;
      places.set({ threadId: bubbleThread, rect, liveAnchor: captureLiveAnchor(rect, frameHost.current), key: frameActivations.current });
      return;
    }
    if (report.type !== "anchored") return;
    // Where the marks are now (the page's word, a hint): a landing's bubble opens at its mark; an
    // open bubble the person hasn't pressed in goes when its passage is gone (it moves by `tracked`),
    // unless its box holds their words or focus (#proj-workspace:#144: they would go with it).
    if (landingBubble?.where === "frame") {
      // Opened once the frame has brought its mark into view (artifactLandingPlace), not where it was before, nor at an edge (the list).
      const result = report.results.find((r) => r.id === landingBubble.id);
      const step = result ? landingStep(result, frameBox?.height ?? Number.POSITIVE_INFINITY, landingBubble.tries ?? 0) : null;
      if (step === "refocus") {
        setLandingBubble({ ...landingBubble, tries: (landingBubble.tries ?? 0) + 1 });
        setFocusKey((key) => key + 1);
      } else if (step) landBubble(step === "land" && result?.rect ? inClient(result.rect, frameBox) : null);
    }
    if (bubbleThread) {
      const result = report.results.find((r) => r.id === bubbleThread);
      if (result && (result.state !== "attached" || !result.rect) && !cardBoxBusy && !cardHeld) closeBubble();
    }
  }, [openThreadFromFrame, trackedMark, bubbleKey, places, landingBubble, landBubble, bubbleThread, bubbleRect, closeBubble, cardBoxBusy, cardHeld, marginReport, marks, notePlaces]);
  // A frame that never says where, however slow (a failed one shows the list at once, above): the
  // landed comment in the list instead, once LANDING_FRAME_CAP_MS is up.
  const waitsForFrame = landingBubble?.where === "frame";
  const landBubbleRef = useRef(landBubble);
  landBubbleRef.current = landBubble;
  const timers = useOwnerTimers();
  useEffect(() => {
    if (!waitsForFrame) return;
    const timer = timers.setTimeout(() => landBubbleRef.current(null), LANDING_FRAME_CAP_MS);
    return () => timers.clearTimeout(timer);
  }, [waitsForFrame, timers]);
  // Without comment mode the person points at nothing in the page: only the markers are live.
  const frameHandle = useRef<PortholeFrameHandle | null>(null);
  const focusMark = useCallback((markId: ArtifactCommentId) => {
    if (!frameHandle.current) return false;
    frameHandle.current.focusMark(markId);
    return true;
  }, []);
  const pagePlace = useCallback(async (): Promise<ArtifactCommentPlace | null> => {
    const frame = frameHandle.current;
    if (!frame) return null;
    try {
      // "unsupported" (a string) is no place; a rejection (a frame without `annotate`) neither.
      return keepArtifactCommentPlace(await frame.place());
    } catch {
      return null;
    }
  }, []);
  const captureAnchor = useCallback((rect: AnnotationRect | null, anchorEl?: Element | null) => captureLiveAnchor(rect, anchorEl ?? frameHost.current), []);
  const frame = useMemo<ArtifactFrameLayer>(() => ({ marks, focusedMark, trackedMark, trackedSelection: false, annotating: () => null, onAnnotation, handle: frameHandle, box: frameHost, captureAnchor }), [marks, focusedMark, trackedMark, onAnnotation, captureAnchor]);
  const shellLanding = landingBubble?.where === "shell" ? landingBubble.id : null;
  const sentId = listSentId ?? (bubble?.kind === "thread" ? bubble.sent ?? null : null);

  const postComment = useCallback<ArtifactCommentsState["postComment"]>((targetId, input) => artifactSource().postComment(targetId, input), []);

  const value = useMemo<ArtifactCommentsState>(() => ({
    data, shownPath, framePage, viewer, comments, failed,
    hasEarlier: olderCursor !== null, loadingEarlier, earlierFailed, loadEarlier, reload,
    reviewShown, shownReview, showAllComments, reviewFilter, panelOpen, setPanelOpen, landedOn,
    activeThreadId, setActiveThreadId, threadFromFrame, openThreadFromFrame, hoveredThreadId, setHoveredThreadId,
    bubble, openThreadBubble, openThreadInList, composeAt, closeBubble, pinBubble, keepBubble, cardHeld,
    focusMark, pagePlace, shellLanding, landBubble, frameFailed, pageShown, pageLoaded, openFromPage, askPageOpen,
    setComposerHasOwnText, holdsOwnWords, boxEngaged, reportBox, unsentAt, reopenUnsent, unsentForList,
    frame, trackedPlaces: places, margin, shellUnits, setShellUnits, added, postComment, revealSent, sentId, replaced, removed, readMark, markPlaces, placesKnown,
  }), [readMark, markPlaces, placesKnown, data, shownPath, framePage, viewer, comments, failed, olderCursor, loadingEarlier, earlierFailed, loadEarlier, reload, reviewShown, shownReview, showAllComments, reviewFilter, panelOpen, setPanelOpen, landedOn, activeThreadId, setActiveThreadId, threadFromFrame, openThreadFromFrame, hoveredThreadId, bubble, openThreadBubble, openThreadInList, composeAt, closeBubble, pinBubble, keepBubble, cardHeld, focusMark, pagePlace, shellLanding, landBubble, frameFailed, pageShown, pageLoaded, openFromPage, askPageOpen, setComposerHasOwnText, frame, places, margin, shellUnits, added, postComment, revealSent, sentId, replaced, removed, holdsOwnWords, boxEngaged, reportBox, unsentAt, reopenUnsent, unsentForList]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
