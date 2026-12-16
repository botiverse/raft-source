import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef } from "react";
import type { MouseEvent } from "react";
import { useIntl } from "react-intl";
import { Badge } from "@botiverse/raft-ui";
import { CommentIcon } from "@botiverse/ricons";
import {
  CommentCard,
  CommentCardMeta,
  CommentCardQuote,
  CommentCardTrigger,
  CommentEntry,
  CommentEntryBody,
  CommentEntryHeader,
  CommentEntryTime,
  CommentMargin,
  CommentMarginItem,
} from "@botiverse/raft-ui/wip";
import { currentTimeMs } from "@botiverse/raft-shared";
import type { ArtifactCommentDraft, ArtifactCommentId } from "@botiverse/raft-shared";
import type { AnnotationRect } from "@botiverse/porthole";

import { formatRelativeTime } from "../../utils/relativeTime";
import { focusLost } from "../../utils/focusGuard";
import { intersectionObserverOf, isElementNode, resizeObserverOf } from "../../utils/ownerDocument";
import { anchorLabel } from "./ArtifactActorParts";
import { ArtifactActorTrigger } from "./ArtifactActorLink";
import { ArtifactCommentText } from "./ArtifactCommentText";
import { MarginThreadCard } from "./ArtifactCommentBubble";
import { anchorOf } from "./artifactComments";
import type { ArtifactCommentThread } from "./artifactComments";
import { useArtifactComments } from "./ArtifactCommentsContext";
import type { ArtifactCommentsState } from "./ArtifactCommentsContext";
import { artifactActorName } from "./artifactFacts";
import { useMarginEntries, useMarginTops } from "./artifactMarginEntries";
import type { MarginEntry } from "./artifactMarginEntries";
import {
  MARGIN_CARD_ROOM_VAR,
  collapsedCardsLift,
  decayMarginWheelOffset,
  frameOriginOf,
  marginOffsetOf,
  marginWheelBounds,
  marginWheelStep,
  openCardLift,
  openCardRoom,
} from "./artifactMarginPlaces";
import type { MarginCardBox } from "./artifactMarginPlaces";
import { useArtifactReview } from "./ArtifactReviewContext";
import { draftDrawn } from "./artifactRestoredFocus";

/**
 * A Markdown Artifact's comments as cards in the margin beside its frame (#proj-workspace:#152;
 * comment redesign mockup v8, Markdown scene; raft-design patterns/comments.md, the margin;
 * raft-ui `CommentMargin`): each posted thread's card level with its passage, collapsed until it is
 * chosen, then the thread's own card in its place (MarginThreadCard: replies, reply box, edit and
 * delete); each of the person's drafts a dashed card that opens the draft's view. Threads on the
 * whole Artifact, or whose passage the page no longer has, stay in the list (the header's
 * Comments): the margin has a place only for what the page says where it is.
 *
 * Where each card goes is the frame's word (artifactMarginPlaces): its tops as last reported,
 * laid out in those coordinates (cards keep document order and never overlap, the open one pinned
 * to its passage), and the whole column moved by how far the page scrolled since (the reference
 * mark followed) and by where the frame's top is. That move is a transform written as the frame
 * reports it, so scrolling re-renders no card. A card whose passage's place isn't known (past the
 * frame's edge: Porthole clamps what it reports there) isn't drawn.
 *
 * A newer frame (Porthole 0.14.10's P132: document mode) says where every passage is in its
 * document, offscreen ones too, and the document's scroll: every card is drawn, laid out in the
 * document's coordinates, and the column moved by the scroll (`marginOffsetOf`), so a card scrolls
 * into the margin with its passage. Those places are the page's word and unclamped (any number
 * within Porthole's bound, far above or below): the margin column clips what it holds to its own
 * box (`overflow: clip`, and the column the containing block of everything in it), so no place a
 * page says puts a card over the rest of the app. That clip is the host's half of P132's promise
 * (THREAT_MODEL §6; Tenny): never take it off, nor draw a card from these places anywhere else.
 * A card wholly outside the column is `inert` (not focusable nor read out: it isn't seen), the
 * active one excepted; focus in it goes to the surface.
 *
 * The keyboard: a collapsed card is a button (aria-expanded); Enter opens the thread's card with
 * focus in it; Esc (or ×) closes it and focus goes back to that thread's button.
 *
 * `page`: the element the frame fills beside the margin, watched for a new width (the page reflows,
 * so every place is asked for again): first as the margin appears (the frame narrowed by its width;
 * its cards wait for that answer, useArtifactMargin), then as the viewer is resized.
 */
export function ArtifactMarkdownMargin({ page }: { page: HTMLElement | null }) {
  const comments = useArtifactComments();
  const column = useRef<HTMLDivElement | null>(null);
  const shift = useRef<HTMLDivElement | null>(null);
  const store = comments?.margin.places ?? null;
  const tops = useMarginTops();
  const requestRefresh = comments?.margin.requestRefresh;

  // The page beside the margin got a size: as the margin is drawn (the frame narrower by it), and
  // again as the viewer is resized (a window, a sidebar opened) or the page's height changes (a find
  // bar). It reflowed, so ask where every mark is now. The observer's first callback comes once the
  // page is laid out beside the margin. No ResizeObserver, no margin: the surface draws none
  // (ArtifactSurface), since this observer is what asks first and raft-ui's CommentMargin needs one.
  useLayoutEffect(() => {
    const PageObserver = resizeObserverOf(page);
    if (!page || !PageObserver || !requestRefresh) return;
    const observer = new PageObserver(() => requestRefresh());
    observer.observe(page);
    return () => observer.disconnect();
  }, [page, requestRefresh]);

  const entries = useMarginEntries(comments);
  const placed = useMemo(() => entries.filter((entry) => tops.has(entry.id)), [entries, tops]);
  const floor = useMemo(() => placed.reduce((low, entry) => Math.min(low, tops.get(entry.id) ?? 0), Number.POSITIVE_INFINITY), [placed, tops]);

  // A thread's card closed (Esc, ×, another card opened) with focus gone with it: back to its button.
  const bubble = comments?.bubble ?? null;
  const openThread = bubble?.kind === "thread" ? bubble.threadId : null;
  const wasOpen = useRef<string | null>(null);
  useLayoutEffect(() => {
    const closed = wasOpen.current;
    wasOpen.current = openThread;
    if (closed === null || closed === openThread) return;
    // Only focus that went with the card (focusLost): never taken from where the person put it.
    if (!focusLost()) return;
    const trigger = column.current?.querySelector<HTMLElement>(`[data-thread-id="${CSS.escape(closed)}"] [data-testid="artifact-margin-thread-open"]`);
    trigger?.focus({ preventScroll: true });
  }, [openThread]);

  // Extra wheel offset within the margin when dense visible-passage cards still overflow the
  // column after baseLift (0: synced with the document; > 0: scrolled further down the cluster).
  const wheelOffset = useRef(0);
  // Last document scroll offset observed by the margin, so direct document scrolls smoothly decay
  // wheelOffset back to 0 without fighting wheel events forwarded from the margin itself.
  const lastScrollOffset = useRef<number | null>(null);
  const lastForwardedAt = useRef(Number.NEGATIVE_INFINITY);

  // Computes the current column transform: unlifted document-aligned baseline minus either
  // openCardLift (when a thread card is open) or collapsedCardsLift (so bottom-clustered collapsed
  // cards aren't clipped at the foot of the column), minus any active margin wheelOffset.
  const placeColumn = useCallback((decayWheelFromDocScroll: boolean) => {
    const host = column.current;
    const moving = shift.current;
    if (!host || !moving || !store) return null;
    const { places: now, frameTop } = store.get();
    const scrollOffset = marginOffsetOf(now);
    if (decayWheelFromDocScroll && lastScrollOffset.current !== null && scrollOffset !== lastScrollOffset.current) {
      if (currentTimeMs() - lastForwardedAt.current > WHEEL_FORWARD_GRACE_MS) {
        wheelOffset.current = decayMarginWheelOffset(wheelOffset.current, Math.abs(scrollOffset - lastScrollOffset.current));
      }
    }
    lastScrollOffset.current = scrollOffset;
    const hostRect = host.getBoundingClientRect();
    const offset = frameTop === null ? 0 : frameTop - hostRect.top;
    const hostHeight = host.clientHeight || hostRect.height;
    const baseY = offset + scrollOffset + (Number.isFinite(floor) ? floor : 0);
    const cards = measureMarginCards(moving, now.tops, offset, scrollOffset, baseY);

    let baseLift = 0;
    if (openThread !== null) {
      const openBubble = host.querySelector<HTMLElement>("[data-testid='artifact-comment-bubble']");
      const openItem = openBubble?.closest<HTMLElement>("[data-slot='comment-margin-item']");
      const resolved = openItem ? Number(openItem.dataset.top) : Number.NaN;
      const height = openItem?.offsetHeight ?? 0;
      if (openItem && Number.isFinite(resolved) && height > 0) {
        const cardTop = baseY + resolved;
        baseLift = openCardLift({ top: cardTop, bottom: cardTop + height }, { top: 0, bottom: hostHeight });
      } else if (openBubble) {
        // Fallback for non-layout test environments (jsdom) where offsetHeight is 0.
        moving.style.transform = `translateY(${baseY}px)`;
        baseLift = openCardLift(openBubble.getBoundingClientRect(), hostRect);
      }
    } else {
      baseLift = collapsedCardsLift(cards, hostHeight);
    }

    const bounds = marginWheelBounds(cards, baseLift, hostHeight);
    wheelOffset.current = Math.min(bounds.max, Math.max(bounds.min, wheelOffset.current));
    const y = baseY - baseLift - wheelOffset.current;
    moving.style.transform = `translateY(${y}px)`;
    return { cards, baseLift, bounds, hostHeight };
  }, [store, floor, openThread]);

  // Reset independent margin wheel offset whenever opening or closing a thread card so the
  // opened thread (or the newly restored stack) lands cleanly in view.
  useLayoutEffect(() => {
    wheelOffset.current = 0;
    placeColumn(false);
  }, [openThread, placed, placeColumn]);

  // Follow document scroll reports from the frame store without re-rendering any card.
  useLayoutEffect(() => {
    if (!store) return;
    placeColumn(false);
    return store.subscribe(() => { placeColumn(true); });
  }, [store, placeColumn]);

  // The open card is never taller than the margin (#triage:#531: a long thread ran past the foot,
  // clipped, its last replies and reply box out of reach): the column's height less the room kept at
  // its top and foot, as a variable the card reads (ThreadInBubble: its comments scroll in a
  // ScrollArea, the reply box stays under them). Written again as the margin is resized (a window, a
  // find bar), alongside recomputing the column lift. No ResizeObserver or no height (jsdom): no bound.
  useLayoutEffect(() => {
    const host = column.current;
    const moving = shift.current;
    const HostObserver = resizeObserverOf(host);
    if (!host || !HostObserver) return;
    const onResize = () => {
      const room = openCardRoom(host.clientHeight);
      if (room === null) host.style.removeProperty(MARGIN_CARD_ROOM_VAR);
      else host.style.setProperty(MARGIN_CARD_ROOM_VAR, `${room}px`);
      placeColumn(false);
    };
    onResize();
    const observer = new HostObserver(onResize);
    observer.observe(host);
    if (moving) observer.observe(moving);
    // CommentMargin writes each card's resolved position to `data-top` after measuring heights;
    // watching those updates keeps collapsedCardsLift and openCardLift in sync even when total
    // container height is unchanged.
    const Mutation = host.ownerDocument.defaultView?.MutationObserver;
    const mutations = moving && Mutation ? new Mutation(() => { placeColumn(false); }) : null;
    mutations?.observe(moving!, { subtree: true, attributes: true, attributeFilter: ["data-top"] });
    return () => {
      observer.disconnect();
      mutations?.disconnect();
    };
  }, [placeColumn]);

  // Keep the open thread card's lift synced as replies load or the reply box grows/shrinks.
  useLayoutEffect(() => {
    const host = column.current;
    if (!host || openThread === null) return;
    const card = host.querySelector<HTMLElement>("[data-testid='artifact-comment-bubble']");
    const CardObserver = resizeObserverOf(card);
    if (!card || !CardObserver) return;
    const observer = new CardObserver(() => { placeColumn(false); });
    observer.observe(card);
    return () => observer.disconnect();
  }, [openThread, placeColumn]);

  // Wheel over the margin column (#triage:#558): let an open card's own ScrollArea scroll first;
  // then scroll overflowing visible-passage margin cards within their bounds; finally forward any
  // remaining wheel delta to the Markdown document iframe so the right margin is never a scroll
  // dead zone. Registered non-passively so preventDefault suppresses outer rubber-banding.
  useEffect(() => {
    const host = column.current;
    if (!host) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const deltaY = normalizeWheelDeltaY(event, host.clientHeight);
      if (deltaY === 0) return;
      if (scrollableAncestorCanScroll(event.target, host, deltaY)) return;
      const state = placeColumn(false);
      if (!state) return;
      const step = marginWheelStep(wheelOffset.current, deltaY, state.bounds);
      if (step.consumed !== 0) {
        wheelOffset.current = step.next;
        placeColumn(false);
      }
      const forwarded = Math.abs(step.remainder) > 0.01 && forwardWheelToFrame(page, step.remainder);
      if (forwarded) lastForwardedAt.current = currentTimeMs();
      if (step.consumed !== 0 || forwarded) event.preventDefault();
    };
    // oxlint-disable-next-line react-doctor/client-passive-event-listeners -- calls event.preventDefault() when consuming dense-margin scroll or forwarding wheel deltas to the Markdown frame
    host.addEventListener("wheel", onWheel, { passive: false });
    return () => host.removeEventListener("wheel", onWheel);
  }, [page, placeColumn]);

  // A card wholly outside the column (clipped: in document mode the cards of passages scrolled away
  // are drawn) is inert, so neither Tab nor a screen reader reaches what isn't seen; the active card
  // (the open thread) never is, so focus in it stays. Watched against the column's own box, so the
  // scroll, the lift and raft-ui's collisions all count. No IntersectionObserver (jsdom): none is.
  useLayoutEffect(() => {
    const host = column.current;
    const Intersections = intersectionObserverOf(host);
    if (!host || !Intersections) return;
    const items = [...host.querySelectorAll<HTMLElement>("[data-slot='comment-margin-item']")];
    const observer = new Intersections((records) => {
      for (const record of records) {
        const item = record.target as HTMLElement;
        const unseen = !record.isIntersecting && !item.hasAttribute("data-active");
        if (item.inert === unseen) continue;
        // Made inert it would drop focus to the body: what holds it hands it to the surface first.
        if (unseen && item.contains(host.ownerDocument.activeElement)) host.closest<HTMLElement>("[data-artifact-focus]")?.focus({ preventScroll: true });
        item.inert = unseen;
      }
    }, { root: host });
    for (const item of items) observer.observe(item);
    return () => {
      observer.disconnect();
      for (const item of items) item.inert = false;
    };
  }, [placed, openThread, comments?.activeThreadId]);

  if (!comments) return null;
  return (
    // Clipped, never scrolled (overflow-clip): a focus inside can't scroll it out of line with the page.
    // The clip is also what holds a card to this column wherever the page says its passage is (P132:
    // unclamped places): `relative` makes the column the containing block of the absolute move inside.
    <div ref={column} className="relative size-full min-h-0 min-w-0 flex-1 overflow-clip" data-testid="artifact-markdown-margin">
      <div ref={shift} className="absolute inset-x-3 top-0 will-change-transform">
        <MarginCards entries={placed} tops={tops} floor={floor} comments={comments} />
      </div>
    </div>
  );
}

/** The cards, laid out from the lowest top (memoized: the scroll moves their column, not them). */
const MarginCards = memo(function MarginCards({ entries, tops, floor, comments }: {
  entries: MarginEntry[];
  tops: ReadonlyMap<string, number>;
  floor: number;
  comments: ArtifactCommentsState;
}) {
  const bubble = comments.bubble;
  const open = bubble?.kind === "thread" ? bubble : null;
  return (
    <CommentMargin>
      {entries.map((entry) => {
        const top = (tops.get(entry.id) ?? 0) - (Number.isFinite(floor) ? floor : 0);
        if (entry.kind === "draft") {
          return (
            <CommentMarginItem key={entry.id} top={top} data-margin-id={entry.id}>
              <MarginDraftCard draft={entry.draft} />
            </CommentMarginItem>
          );
        }
        const isOpen = open?.threadId === entry.thread.id;
        return (
          <CommentMarginItem key={entry.id} top={top} active={isOpen || comments.activeThreadId === entry.thread.id} data-margin-id={entry.id}>
            {isOpen && open ? <MarginThreadCard bubble={open} /> : <MarginThreadSummary thread={entry.thread} />}
          </CommentMarginItem>
        );
      })}
    </CommentMargin>
  );
});

const WHEEL_FORWARD_GRACE_MS = 150;
const WHEEL_LINE_PX = 16;
const WHEEL_MAX_PX = 2000;

/** Reads each placed card's passage anchor and unlifted box from CommentMargin's `data-top` & layout height. */
function measureMarginCards(
  moving: HTMLElement,
  tops: ReadonlyMap<string, number>,
  offset: number,
  scrollOffset: number,
  baseY: number,
): MarginCardBox[] {
  const out: MarginCardBox[] = [];
  for (const item of moving.querySelectorAll<HTMLElement>("[data-slot='comment-margin-item'][data-margin-id]")) {
    const id = item.dataset.marginId;
    if (!id) continue;
    const docTop = tops.get(id);
    if (docTop === undefined) continue;
    const resolved = Number(item.dataset.top ?? "0");
    const height = item.offsetHeight;
    if (!Number.isFinite(resolved) || height <= 0) continue;
    const cardTop = baseY + resolved;
    out.push({ anchorTop: offset + scrollOffset + docTop, cardTop, cardBottom: cardTop + height });
  }
  return out;
}

function normalizeWheelDeltaY(event: WheelEvent, pageHeight: number): number {
  const raw = event.deltaY;
  if (!Number.isFinite(raw) || raw === 0) return 0;
  const px = event.deltaMode === 1 ? raw * WHEEL_LINE_PX : event.deltaMode === 2 ? raw * (pageHeight || 600) : raw;
  return Math.max(-WHEEL_MAX_PX, Math.min(WHEEL_MAX_PX, px));
}

function scrollableAncestorCanScroll(target: EventTarget | null, boundary: HTMLElement, deltaY: number): boolean {
  let node: Element | null = isElementNode(target) ? target : null;
  const view = boundary.ownerDocument.defaultView;
  if (!view) return false;
  while (node && node !== boundary) {
    if (node.scrollHeight > node.clientHeight + 1) {
      const overflowY = view.getComputedStyle(node).overflowY;
      if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
        const canScroll = deltaY > 0
          ? node.scrollTop + node.clientHeight < node.scrollHeight - 1
          : node.scrollTop > 1;
        if (canScroll) return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function forwardWheelToFrame(page: HTMLElement | null, deltaY: number): boolean {
  if (!page || !Number.isFinite(deltaY) || deltaY === 0) return false;
  const iframe = page.querySelector<HTMLIFrameElement>("iframe:not([data-porthole-door])");
  const target = iframe?.contentWindow;
  if (!iframe || !target) return false;
  const origin = frameOriginOf(iframe.getAttribute("src") || iframe.src);
  if (!origin) return false;
  target.postMessage({ type: "raft:margin-wheel", deltaY: Math.max(-WHEEL_MAX_PX, Math.min(WHEEL_MAX_PX, deltaY)) }, origin);
  return true;
}


/** A box on screen for the card the person chose (its own box, client px). */
function rectOf(element: Element): AnnotationRect {
  const box = element.getBoundingClientRect();
  return { x: box.left, y: box.top, width: box.width, height: box.height };
}

/**
 * A posted thread, collapsed (raft-design comments.md): who started it and what they said, cut to 2
 * lines (CommentEntryBody `clamp`), and how many replies; choosing it opens the thread here. The
 * passage isn't repeated on the card: it sits beside the passage's highlight, and every card here
 * is on a passage (whole-Artifact threads stay in the list). The passage is said only to a screen
 * reader (CommentCardQuote is hidden on screen), as the trigger's description.
 */
function MarginThreadSummary({ thread }: { thread: ArtifactCommentThread }) {
  const intl = useIntl();
  const { formatMessage, locale } = intl;
  const comments = useArtifactComments();
  const quoteId = useId();
  const first = thread.root ?? thread.first;
  const anchor = anchorOf(first);
  const name = first.deletedAt ? "" : artifactActorName(first.author, formatMessage);
  const label = first.deletedAt
    ? formatMessage({ id: "artifacts.comments.deleted" })
    : formatMessage({ id: "artifacts.comments.margin.commentFrom" }, { name });
  const replies = thread.replies.filter((reply) => !reply.deletedAt).length;
  const openThreadBubble = comments?.openThreadBubble;
  const open = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const card = event.currentTarget.closest("[data-slot='comment-card']") ?? event.currentTarget;
    openThreadBubble?.(thread.id as ArtifactCommentId, rectOf(card));
  }, [openThreadBubble, thread.id]);
  return (
    <CommentCard data-thread-id={thread.id} data-testid="artifact-margin-thread">
      {/* Collapsed: this thread's card is closed (opened, MarginThreadCard takes its place). Placed before content so the actor trigger stays above it. */}
      <CommentCardTrigger
        aria-label={label}
        aria-expanded={false}
        aria-describedby={anchor ? quoteId : undefined}
        onClick={open}
        data-testid="artifact-margin-thread-open"
      />
      {anchor ? <CommentCardQuote id={quoteId}>{anchorLabel(anchor, intl)}</CommentCardQuote> : null}
      <CommentEntry>
        {first.deletedAt ? (
          <CommentEntryBody className="text-foreground-hint italic">{formatMessage({ id: "artifacts.comments.deleted" })}</CommentEntryBody>
        ) : (
          <>
            <CommentEntryHeader>
              <ArtifactActorTrigger actor={first.author} context="comment-entry" className="relative z-raised">
                {name}
              </ArtifactActorTrigger>
              <CommentEntryTime dateTime={first.createdAt}>{formatRelativeTime(first.createdAt, locale) ?? ""}</CommentEntryTime>
            </CommentEntryHeader>
            <CommentEntryBody clamp>
              <ArtifactCommentText body={first.body} viewer={comments?.viewer ?? null} />
            </CommentEntryBody>
          </>
        )}
      </CommentEntry>
      {replies > 0 ? (
        <CommentCardMeta>
          <CommentIcon aria-hidden />
          {formatMessage({ id: "artifacts.comments.margin.replyCount" }, { count: replies })}
        </CommentCardMeta>
      ) : null}
    </CommentCard>
  );
}

/** One of the person's drafts: dashed, "Draft"; choosing it opens the draft's own view (edit, delete). */
function MarginDraftCard({ draft }: { draft: ArtifactCommentDraft }) {
  const { formatMessage } = useIntl();
  const comments = useArtifactComments();
  const openDraftView = useArtifactReview()?.openDraftView;
  const excerpt = draft.body.map((part) => (part.type === "text" ? part.text : "")).join("").trim().slice(0, 60);
  const open = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const card = event.currentTarget.closest("[data-slot='comment-card']") ?? event.currentTarget;
    openDraftView?.(draft.id, rectOf(card), card);
  }, [openDraftView, draft.id]);
  // Made again by its deletion's toast (its Undo): focus comes as it is drawn (a ref, at once on
  // mount), which is once the frame says where its new mark is.
  const draftId = draft.id;
  const attachTrigger = useCallback((element: HTMLButtonElement | null) => {
    if (element) draftDrawn(draftId);
  }, [draftId]);
  return (
    <CommentCard className="border-dashed" data-draft-id={draft.id} data-testid="artifact-margin-draft">
      <CommentCardMeta>
        <Badge appearance="outline" className="shrink-0">{formatMessage({ id: "artifacts.review.draftTag" })}</Badge>
      </CommentCardMeta>
      <CommentEntry>
        <CommentEntryBody clamp>
          <ArtifactCommentText body={draft.body} viewer={comments?.viewer ?? null} />
        </CommentEntryBody>
      </CommentEntry>
      {openDraftView ? (
        <CommentCardTrigger
          ref={attachTrigger}
          aria-label={formatMessage({ id: "artifacts.review.editDraftNamed" }, { excerpt })}
          onClick={open}
          data-testid="artifact-margin-draft-open"
        />
      ) : null}
    </CommentCard>
  );
}

