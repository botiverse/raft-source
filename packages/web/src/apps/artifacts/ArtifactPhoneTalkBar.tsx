import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
// oxlint-disable-next-line react-doctor/no-flush-sync -- Tapping the talk bar mounts and focuses the reply bar within the tap gesture so iOS Safari/WKWebView raises the keyboard + dictation in one tap (raft-design #1435).
import { createPortal, flushSync } from "react-dom";
import { useIntl } from "react-intl";
import { ChevronRight, X } from "lucide-react";
import { Button, ListRow, ListRowDescription, ListRowMeta, ListRowTitle, usePortalContainer } from "@botiverse/raft-ui";
import { CommentIcon } from "@botiverse/ricons";
import { focusField } from "@botiverse/porthole";
import { currentTimeMs } from "@botiverse/raft-shared";
import type { ArtifactAgentWorking, ArtifactComment, ArtifactCommentId, ArtifactPresence, ArtifactShownActor, ArtifactViewerData } from "@botiverse/raft-shared";

import { timersOf, useOwnerDocument } from "../../utils/ownerDocument";
import { ArtifactActorAvatar, PageText } from "./ArtifactActorParts";
import { selectionQuoteText } from "./artifactSelectionQuote";
import ArtifactCommentBox from "./ArtifactCommentBox";
import type { ArtifactCommentBoxKeep, ArtifactCommentBoxMode } from "./ArtifactCommentBox";
import { commentCount, useArtifactComments } from "./ArtifactCommentsContext";
import {
  eventServer,
  trackArtifactPhoneStatus,
  trackArtifactPhoneTalk,
  trackArtifactViewerAction,
} from "./artifactAnalytics";
import type { ArtifactPhoneStatusState, ArtifactPhoneTalkSurface } from "./artifactAnalytics";
import { artifactActorName } from "./artifactFacts";
import { isInputMethodKey } from "./artifactInputMethodKey";
import { LIST_ON_ARTIFACT, useWholePagePlace } from "./artifactListCompose";
import { readsInOwnServer } from "./artifactOwnServer";
import { resolvePhoneStatusLine } from "./artifactPhoneStatusModel";
import type { PhoneStatusLine } from "./artifactPhoneStatusModel";
import { ArtifactPhoneTalkContext, useArtifactPhoneTalk } from "./artifactPhoneTalkContext";
import type { ArtifactPhoneTalkComposerPlacement, ArtifactPhoneTalkState } from "./artifactPhoneTalkContext";
import { ArtifactPhoneTalkMic } from "./ArtifactPhoneTalkMic";
import { pressBoxMic } from "./artifactTalkMicPress";
import type { TalkMicPress } from "./artifactTalkMicPress";
import type { DismissBy } from "./artifactDismissLayer";
import { useArtifactReview } from "./ArtifactReviewContext";
import { useSoftKeyboardBox } from "./artifactSoftKeyboard";
import { useArmed } from "./useArmed";
import { useDismissable } from "./useArtifactDismiss";
import { useDraftOptionAt } from "./useDraftOption";
import { ON_SHEET_SURFACE_CLASS } from "./artifactSheetSurface";

const TALK_BAR_MODE: ArtifactCommentBoxMode = { kind: "new", target: LIST_ON_ARTIFACT, replyTo: null };
const TALK_COMPOSER_SURFACE = "selection-bar" as const;
const MIDDOT = "\u00b7";

function statusLineEventState(status: PhoneStatusLine): ArtifactPhoneStatusState {
  switch (status.kind) {
    case "agent-working": return "working";
    case "sent": return "sent";
    case "agent-replied": return "replied";
    case "agent-published": return "published";
    case "drafts": return "drafts";
    case "drafts-load-failed":
    case "drafts-send-failed":
      return "failed";
  }
}

function useTalkPlaceholder(author: ArtifactShownActor): string {
  const { formatMessage } = useIntl();
  if (author.type === "agent") {
    return formatMessage(
      { id: "artifacts.phone.talkPlaceholderAgent" },
      { name: artifactActorName(author, formatMessage) },
    );
  }
  return formatMessage({ id: "artifacts.phone.talkPlaceholderHuman" });
}

/**
 * True while `working` has not yet reached its `expiresAt` timestamp; schedules
 * one timeout in the owning window to clear automatically at `expiresAt` even
 * if the server TTL expires silently without a clear ping (#proj-mobile:#377).
 */
function useAgentWorkingActive(working: ArtifactAgentWorking | null): boolean {
  const doc = useOwnerDocument();
  const expiresAt = working?.expiresAt ?? null;
  const [expiredFor, setExpiredFor] = useState<string | null>(null);
  const expiresMs = expiresAt === null ? Number.NaN : Date.parse(expiresAt);
  const active = expiresAt !== null
    && expiredFor !== expiresAt
    && Number.isFinite(expiresMs)
    && expiresMs > currentTimeMs();

  useEffect(() => {
    if (!active || expiresAt === null) return;
    const remaining = expiresMs - currentTimeMs();
    const timers = timersOf(doc);
    const id = timers.setTimeout(() => setExpiredFor(expiresAt), Math.max(0, remaining));
    return () => timers.clearTimeout(id);
  }, [active, doc, expiresAt, expiresMs]);

  return active;
}

/**
 * Owns the phone talk bar's open/draft/status-line state for one Artifact surface
 * (#proj-mobile:#366, #proj-mobile:#376, #proj-mobile:#377, raft-design #1435 + msg=625d00a4).
 */
export function ArtifactPhoneTalkProvider({
  data,
  enabled,
  presence = null,
  onOpenVersions,
  children,
}: {
  data: ArtifactViewerData;
  enabled: boolean;
  presence?: ArtifactPresence | null;
  onOpenVersions: () => void;
  children: ReactNode;
}) {
  const comments = useArtifactComments();
  const review = useArtifactReview();
  const { id, author, version, latestVersion } = data.card;
  const canUse = enabled && comments !== null && data.capabilities.comment && readsInOwnServer(data.card);
  const agentWorking = useAgentWorkingActive(canUse && author.type === "agent" ? (presence?.agentWorking ?? null) : null);

  const [composerPlacement, setComposerPlacement] = useState<ArtifactPhoneTalkComposerPlacement | null>(null);
  const composerOpen = composerPlacement !== null;
  const [composerInsert, setComposerInsert] = useState<{ key: number; text: string } | null>(null);
  const insertSeq = useRef(0);
  const [explicitSentId, setExplicitSentId] = useState<ArtifactCommentId | null>(null);
  const [dismissedReplyId, setDismissedReplyId] = useState<ArtifactCommentId | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<number | null>(null);
  const [draftsSendFailed, setDraftsSendFailed] = useState(false);
  const [sendingDrafts, setSendingDrafts] = useState(false);

  // Baseline captured once per Artifact opening (when the initial comment list first arrives).
  const [baseline, setBaseline] = useState<{
    artifactId: string;
    commentIds: ReadonlySet<string> | null;
    initialVersion: number;
  }>({
    artifactId: id,
    commentIds: null,
    initialVersion: version,
  });
  const commentList = comments?.comments ?? null;
  const viewer = comments?.viewer ?? null;

  if (baseline.artifactId !== id) {
    setBaseline({
      artifactId: id,
      commentIds: commentList ? new Set(commentList.map((c) => c.id)) : null,
      initialVersion: version,
    });
    setComposerPlacement(null);
    setComposerInsert(null);
    setExplicitSentId(null);
    setDismissedReplyId(null);
    setDismissedVersion(null);
    setDraftsSendFailed(false);
  } else if (baseline.commentIds === null && commentList !== null) {
    setBaseline({
      ...baseline,
      commentIds: new Set(commentList.map((c) => c.id)),
    });
  }

  // Keep composer placement aligned with the Comments sheet's transitions: closing the sheet (or
  // opening a thread/review inside it) drops a sheet composer so reopening starts closed, and
  // opening the sheet drops a page composer so no page portal lingers behind the modal Drawer (#proj-workspace:#519).
  const panelOpen = comments?.panelOpen ?? false;
  const activeThreadId = comments?.activeThreadId ?? null;
  const reviewShown = comments?.reviewShown ?? null;
  const [seenSheet, setSeenSheet] = useState({ panelOpen, activeThreadId, reviewShown });
  if (seenSheet.panelOpen !== panelOpen || seenSheet.activeThreadId !== activeThreadId || seenSheet.reviewShown !== reviewShown) {
    const panelChanged = seenSheet.panelOpen !== panelOpen;
    const threadOpened = seenSheet.activeThreadId !== activeThreadId && activeThreadId !== null;
    const reviewOpened = seenSheet.reviewShown !== reviewShown && reviewShown !== null;
    setSeenSheet({ panelOpen, activeThreadId, reviewShown });
    if (
      (panelChanged && panelOpen && composerPlacement === "page")
      || (composerPlacement === "sheet" && ((panelChanged && !panelOpen) || threadOpened || reviewOpened))
    ) {
      setComposerPlacement(null);
      setComposerInsert(null);
    }
  }

  const { sentCommentId, latestAgentReplyId } = useMemo(() => {
    let ownId: ArtifactCommentId | null = explicitSentId;
    let agentId: ArtifactCommentId | null = null;
    if (baseline.commentIds && commentList) {
      for (const c of commentList) {
        if (baseline.commentIds.has(c.id)) continue;
        if (viewer && c.author.id === viewer.id && c.author.type === viewer.type) {
          ownId = c.id;
        } else if (author.type === "agent" && c.author.type === "agent" && c.author.id === author.id) {
          agentId = c.id;
        }
      }
    }
    return { sentCommentId: ownId, latestAgentReplyId: agentId };
  }, [baseline.commentIds, commentList, explicitSentId, viewer, author.id, author.type]);

  const agentPublished = useMemo(() => {
    if (author.type !== "agent" || version <= baseline.initialVersion || version !== latestVersion || version === dismissedVersion) {
      return null;
    }
    const summary = data.versions.find((v) => v.number === version) ?? null;
    if (summary && (summary.publisher.type !== "agent" || summary.publisher.id !== author.id)) {
      return null;
    }
    return {
      version,
      note: summary?.note?.trim() || null,
      replyCommentId: latestAgentReplyId,
    };
  }, [author.id, author.type, version, baseline.initialVersion, latestVersion, dismissedVersion, data.versions, latestAgentReplyId]);

  const agentReplied = useMemo(() => {
    if (agentPublished !== null || latestAgentReplyId === null || latestAgentReplyId === dismissedReplyId) {
      return null;
    }
    return { commentId: latestAgentReplyId };
  }, [agentPublished, latestAgentReplyId, dismissedReplyId]);

  const draftCount = review?.draftCount ?? 0;
  if (draftsSendFailed && draftCount === 0) {
    setDraftsSendFailed(false);
  }

  const openedAtRef = useRef<number>(currentTimeMs());
  const composerSurfaceRef = useRef<ArtifactPhoneTalkSurface>("talk_bar");
  const shownTalkForIdRef = useRef<string | null>(null);
  const shownStatusRef = useRef<{ id: string; state: ArtifactPhoneStatusState } | null>(null);

  useEffect(() => {
    openedAtRef.current = currentTimeMs();
    shownStatusRef.current = null;
  }, [id]);

  useEffect(() => {
    if (!canUse || shownTalkForIdRef.current === id) return;
    shownTalkForIdRef.current = id;
    trackArtifactPhoneTalk({ action: "shown", surface: "talk_bar" });
  }, [canUse, id]);

  const reportTalkEvent = useCallback((action: "opened" | "sent", surface?: ArtifactPhoneTalkSurface) => {
    const resolvedSurface = surface ?? composerSurfaceRef.current;
    if (action === "sent") {
      const secondsSinceOpen = (currentTimeMs() - openedAtRef.current) / 1000;
      trackArtifactPhoneTalk({ action: "sent", surface: resolvedSurface, secondsSinceOpen });
    } else {
      trackArtifactPhoneTalk({ action: "opened", surface: resolvedSurface });
    }
  }, []);

  const openComposer = useCallback((surface: ArtifactPhoneTalkSurface = "talk_bar") => {
    composerSurfaceRef.current = surface;
    setComposerInsert(null);
    setComposerPlacement(surface === "list" ? "sheet" : "page");
    trackArtifactPhoneTalk({ action: "opened", surface });
  }, []);
  const openComposerWithText = useCallback((text: string) => {
    composerSurfaceRef.current = "talk_bar";
    insertSeq.current += 1;
    setComposerInsert({ key: insertSeq.current, text });
    setComposerPlacement("page");
    trackArtifactPhoneTalk({ action: "opened", surface: "talk_bar" });
  }, []);
  const closeComposer = useCallback(() => {
    setComposerPlacement(null);
    setComposerInsert(null);
  }, []);
  const noteSentComment = useCallback((commentId: ArtifactCommentId) => {
    setExplicitSentId(commentId);
  }, []);

  const submitReview = review?.submit;
  const reviewProblem = review?.problem ?? null;
  const reloadDrafts = review?.reloadDrafts;
  const sendDrafts = useCallback(() => {
    if (!submitReview || sendingDrafts) return;
    const at = eventServer();
    trackArtifactPhoneStatus({ action: "pressed", state: draftsSendFailed || reviewProblem !== null ? "failed" : "drafts" }, at);
    setSendingDrafts(true);
    setDraftsSendFailed(false);
    void submitReview({ openPanel: false })
      .then(() => {
        setSendingDrafts(false);
        const secondsSinceOpen = (currentTimeMs() - openedAtRef.current) / 1000;
        trackArtifactPhoneTalk({ action: "sent", surface: composerSurfaceRef.current, secondsSinceOpen }, at);
      })
      .catch(() => {
        setDraftsSendFailed(true);
        setSendingDrafts(false);
      });
  }, [submitReview, sendingDrafts, draftsSendFailed, reviewProblem]);

  const hasSubmitProblem = reviewProblem !== null;
  const retryLoadDrafts = useCallback(() => {
    trackArtifactPhoneStatus({ action: "pressed", state: "failed" });
    reloadDrafts?.();
  }, [reloadDrafts]);

  const statusLine = useMemo(() => {
    if (!canUse) return null;
    return resolvePhoneStatusLine({
      author,
      draftsFailed: review?.draftsFailed ?? false,
      draftsSendFailed: draftsSendFailed || hasSubmitProblem,
      agentWorking,
      agentPublished,
      agentReplied,
      draftCount,
      sentCommentId,
    });
  }, [canUse, author, review?.draftsFailed, draftsSendFailed, hasSubmitProblem, agentWorking, agentPublished, agentReplied, draftCount, sentCommentId]);

  const statusEventState = statusLine ? statusLineEventState(statusLine) : null;
  useEffect(() => {
    if (!canUse || statusEventState === null) {
      shownStatusRef.current = null;
      return;
    }
    const prev = shownStatusRef.current;
    if (prev && prev.id === id && prev.state === statusEventState) return;
    shownStatusRef.current = { id, state: statusEventState };
    trackArtifactPhoneStatus({ action: "shown", state: statusEventState });
  }, [canUse, id, statusEventState]);

  const setPanelOpen = comments?.setPanelOpen;
  const setActiveThreadId = comments?.setActiveThreadId;
  const openStatusTarget = useCallback(() => {
    if (!statusLine) return;
    trackArtifactPhoneStatus({ action: "pressed", state: statusLineEventState(statusLine) });
    if (statusLine.kind === "agent-published") {
      setDismissedVersion(statusLine.version);
      if (statusLine.replyCommentId) {
        setDismissedReplyId(statusLine.replyCommentId);
        setActiveThreadId?.(statusLine.replyCommentId);
        trackArtifactViewerAction("comments_open");
        setPanelOpen?.(true);
      } else {
        onOpenVersions();
      }
      return;
    }
    if (statusLine.kind === "agent-replied") {
      setDismissedReplyId(statusLine.commentId);
      setActiveThreadId?.(statusLine.commentId);
      trackArtifactViewerAction("comments_open");
      setPanelOpen?.(true);
      return;
    }
    if (statusLine.kind === "agent-working" || statusLine.kind === "sent") {
      if (statusLine.commentId) setActiveThreadId?.(statusLine.commentId);
      trackArtifactViewerAction("comments_open");
      setPanelOpen?.(true);
    }
  }, [statusLine, setActiveThreadId, setPanelOpen, onOpenVersions]);

  const value = useMemo<ArtifactPhoneTalkState>(() => ({
    enabled: canUse,
    composerOpen,
    composerPlacement,
    composerInsert,
    openComposer,
    openComposerWithText,
    closeComposer,
    noteSentComment,
    reportTalkEvent,
    statusLine,
    sendingDrafts,
    sendDrafts,
    retryLoadDrafts,
    openStatusTarget,
  }), [
    canUse,
    composerOpen,
    composerPlacement,
    composerInsert,
    openComposer,
    openComposerWithText,
    closeComposer,
    noteSentComment,
    reportTalkEvent,
    statusLine,
    sendingDrafts,
    sendDrafts,
    retryLoadDrafts,
    openStatusTarget,
  ]);

  return <ArtifactPhoneTalkContext.Provider value={value}>{children}</ArtifactPhoneTalkContext.Provider>;
}

/**
 * Solid 36px status row directly above the phone talk bar (`layer-card`, top & bottom seams).
 * Whole-row button ONLY for agent states; drafts & retry expose ONLY their action button.
 */
export function ArtifactPhoneStatusLine({ author }: { author: ArtifactShownActor }) {
  const { formatMessage } = useIntl();
  const talk = useArtifactPhoneTalk();
  const status = talk?.statusLine ?? null;
  if (!talk || !status) return null;

  const authorName = artifactActorName(author, formatMessage);

  if (status.kind === "drafts-load-failed" || status.kind === "drafts-send-failed") {
    const isLoad = status.kind === "drafts-load-failed";
    return (
      <div
        role="status"
        className="flex min-h-9 shrink-0 items-center justify-between gap-2 border-t border-line-seam bg-layer-card px-3 py-1 text-footnote text-foreground"
        data-testid="artifact-phone-status-line"
        data-status-kind={status.kind}
      >
        <span className="min-w-0 truncate text-danger-strong">
          {formatMessage({ id: isLoad ? "artifacts.phone.statusDraftsLoadFailed" : "artifacts.phone.statusDraftsSendFailed" })}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 shrink-0 px-2 text-footnote font-semibold"
          onClick={isLoad ? talk.retryLoadDrafts : talk.sendDrafts}
          disabled={!isLoad && talk.sendingDrafts}
          data-testid="artifact-phone-status-action"
        >
          {formatMessage({ id: "artifacts.review.retry" })}
        </Button>
      </div>
    );
  }

  if (status.kind === "drafts") {
    return (
      <ListRow
        variant="entry"
        interactive={false}
        role="status"
        className="min-h-9 w-full shrink-0 justify-between gap-2 border-t border-line-seam bg-layer-card px-3 py-1 text-footnote"
        data-testid="artifact-phone-status-line"
        data-status-kind="drafts"
      >
        <ListRowDescription className="min-w-0 flex-1 truncate text-footnote">
          {formatMessage({ id: "artifacts.phone.statusDrafts" }, { count: status.count })}
        </ListRowDescription>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 shrink-0 px-2.5 text-footnote font-semibold"
          onClick={talk.sendDrafts}
          disabled={talk.sendingDrafts}
          data-testid="artifact-phone-status-action"
        >
          {formatMessage({ id: "artifacts.comments.send" })}
        </Button>
      </ListRow>
    );
  }

  let primaryText: string;
  let detailText: string | null = null;
  if (status.kind === "agent-working") {
    primaryText = formatMessage({ id: "artifacts.phone.statusWorking" }, { name: authorName });
    detailText = status.commentId !== null ? formatMessage({ id: "artifacts.phone.statusWorkingDetail" }) : null;
  } else if (status.kind === "agent-published") {
    primaryText = formatMessage({ id: "artifacts.phone.statusPublished" }, { name: authorName, version: status.version });
    detailText = status.note;
  } else if (status.kind === "agent-replied") {
    primaryText = formatMessage({ id: "artifacts.phone.statusReplied" }, { name: authorName });
  } else {
    primaryText = formatMessage({ id: "artifacts.phone.statusSent" }, { name: authorName });
  }

  return (
    <ListRow
      variant="entry"
      onClick={talk.openStatusTarget}
      className="min-h-9 w-full shrink-0 gap-2 border-t border-line-seam bg-layer-card px-3 py-1 text-start text-footnote"
      data-testid="artifact-phone-status-line"
      data-status-kind={status.kind}
    >
      <ArtifactActorAvatar
        actor={author}
        context="comment-entry"
        presence={status.kind === "agent-working" ? "busy" : undefined}
        className="shrink-0"
      />
      <span className="flex min-w-0 flex-1 items-baseline gap-1 truncate">
        <ListRowTitle className="flex-none text-footnote font-semibold">{primaryText}</ListRowTitle>
        {detailText ? (
          <>
            <ListRowDescription aria-hidden className="flex-none text-footnote">{MIDDOT}</ListRowDescription>
            <ListRowDescription className="min-w-0 truncate text-footnote">{detailText}</ListRowDescription>
          </>
        ) : null}
      </span>
      <ListRowMeta className="shrink-0">
        <ChevronRight aria-hidden className="size-4" />
      </ListRowMeta>
    </ListRow>
  );
}

/**
 * The phone talk bar at the bottom of the Artifact page (`variant="page"`) or inside
 * the Comments bottom sheet (`variant="sheet"`). Uses a fake-input button (44px, `rounded-(--control-radius)`,
 * never a real textarea fixed at the bottom) so iOS Safari/WKWebView never jumps the page on focus.
 */
export function ArtifactPhoneTalkBar({
  author,
  variant = "page",
}: {
  author: ArtifactShownActor;
  variant?: "page" | "sheet";
}) {
  const intl = useIntl();
  const { formatMessage, formatNumber } = intl;
  const talk = useArtifactPhoneTalk();
  const comments = useArtifactComments();
  const review = useArtifactReview();
  const ownDoc = useOwnerDocument();
  const placeholder = useTalkPlaceholder(author);

  const pendingSelection = variant === "page"
    && review !== null
    && review.status !== "reviewing"
    && review.selection !== null
    && !(review.selection.writing ?? false)
    && !review.selection.fromPage
    ? review.selection
    : null;
  const selectionWriting = variant === "page"
    && review !== null
    && review.status !== "reviewing"
    && Boolean(review.selection?.writing)
    && !review.selection?.fromPage
    && !(review.selection?.place.type === "annotation" && review.selection.place.data.kind === "element");
  const selectionArmed = useArmed(pendingSelection?.key ?? null);
  const quoteText = pendingSelection ? selectionQuoteText(pendingSelection.place, intl) : null;

  const openComments = useCallback(() => {
    trackArtifactViewerAction("comments_open");
    comments?.setPanelOpen(true);
  }, [comments]);

  const pressClearSelection = useCallback(() => {
    review?.commentSent();
  }, [review]);

  // The field opens the reply box (on the selection, with one) and focuses it within the tap; the mic does the same
  // and hands its press to the box's own mic, still within the press (the browser's mic permission and audio need
  // the gesture). A finger's press goes on as the box mic's own (its gesture: a tap dictates until the next tap, a
  // hold until the finger lifts); a keyboard press clicks it (until the next press).
  const openReply = useCallback((dictate: TalkMicPress | "keyboard" | null) => {
    if (!talk) return;
    let box = "artifact-phone-talk-composer";
    if (variant === "page" && review && pendingSelection) {
      talk.reportTalkEvent("opened", "selection");
      flushSync(() => {
        review.commentNow();
      });
      box = "artifact-review-composer";
    } else {
      flushSync(() => {
        talk.openComposer(variant === "sheet" ? "list" : "talk_bar");
      });
    }
    const root = ownDoc.querySelector(`[data-testid='${box}']`);
    const input = root?.querySelector<HTMLTextAreaElement>("textarea[data-testid='artifact-comment-input']");
    if (input) focusField(input);
    if (dictate) pressBoxMic(root?.querySelector<HTMLButtonElement>("[data-testid='composer-voice-dictation-button']") ?? null, dictate);
  }, [talk, variant, review, pendingSelection, ownDoc]);
  const pressField = useCallback(() => openReply(null), [openReply]);
  const pressMic = useCallback((press: TalkMicPress | "keyboard") => openReply(press), [openReply]);

  if (!talk?.enabled) return null;

  // Keep the dock's full slot (including any status line) reserved (invisible + inert) while
  // either the whole-page or selection keyboard reply composer sits over it so opening/closing
  // the composer never bounces the document/iframe height (#proj-workspace:#457, #460).
  // While text is selected (not yet writing), the talk bar stays visible and attaches a
  // single-line quote strip overlay directly above it so selection handles never jump (#460).
  const reservedForComposer = variant === "page" && (talk.composerPlacement === "page" || selectionWriting);
  const showQuoteStrip = pendingSelection !== null && !reservedForComposer;

  const count = comments ? commentCount(comments) : 0;
  const countLabel = count > 0
    ? formatMessage({ id: "artifacts.comments.toggle" }, { count })
    : formatMessage({ id: "artifacts.comments.title" });
  const countText = count > 99
    ? formatMessage({ id: "artifacts.comments.countOver" }, { count: 99 })
    : formatNumber(count);

  return (
    <div
      className={reservedForComposer ? "pointer-events-none invisible shrink-0" : "shrink-0"}
      aria-hidden={reservedForComposer || undefined}
      inert={reservedForComposer || undefined}
      data-testid={variant === "page" ? "artifact-phone-talk-dock" : "artifact-phone-sheet-talk-dock"}
      data-reserved-for-composer={reservedForComposer || undefined}
    >
      {variant === "page" ? (
        <div
          className={showQuoteStrip ? "pointer-events-none invisible" : undefined}
          aria-hidden={showQuoteStrip || undefined}
          inert={showQuoteStrip || undefined}
        >
          <ArtifactPhoneStatusLine author={author} />
        </div>
      ) : null}
      <div className="relative">
        {showQuoteStrip ? (
          <div
            role="group"
            aria-label={formatMessage({ id: "artifacts.review.optionsLabel" })}
            inert={selectionArmed || undefined}
            className={`absolute inset-x-0 bottom-full z-float flex min-h-10 items-center gap-2 border-t border-line-seam bg-layer-card ps-3 pe-1.5 py-1 text-footnote text-foreground ${ON_SHEET_SURFACE_CLASS}`}
            data-testid="artifact-phone-selection-quote"
            data-armed={selectionArmed || undefined}
          >
            <span aria-hidden className="h-3.5 w-0.5 shrink-0 rounded-full bg-line-strong" />
            <ListRowDescription className="min-w-0 flex-1 truncate text-footnote" data-testid="artifact-phone-selection-quote-text">
              {quoteText ? <PageText text={quoteText} /> : null}
            </ListRowDescription>
            <button
              type="button"
              onClick={pressClearSelection}
              aria-label={formatMessage({ id: "artifacts.review.clearSelection" })}
              className="relative inline-flex size-8 shrink-0 items-center justify-center rounded-(--control-radius) text-foreground before:absolute before:top-1/2 before:left-1/2 before:size-11 before:-translate-x-1/2 before:-translate-y-1/2 before:content-[''] active:bg-fill-subtle [&_svg]:size-4"
              data-testid="artifact-review-clear-selection"
            >
              <X aria-hidden />
            </button>
          </div>
        ) : null}
        <div
          className={`flex items-center gap-2 border-t border-line-seam bg-layer-canvas px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] ${ON_SHEET_SURFACE_CLASS}`}
          data-testid={variant === "page" ? "artifact-phone-talk-bar" : "artifact-phone-sheet-talk-bar"}
        >
          {variant === "page" ? (
            <button
              type="button"
              onClick={openComments}
              aria-label={countLabel}
              className="inline-flex h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-(--control-radius) px-2 text-foreground active:bg-fill-subtle [&_svg]:size-5"
              data-testid="artifact-phone-talk-comments"
            >
              <CommentIcon aria-hidden />
              {count > 0 ? (
                <span aria-hidden className="font-mono text-callout font-semibold text-foreground" data-testid="artifact-comment-count">
                  {countText}
                </span>
              ) : null}
            </button>
          ) : null}
          <ListRow
            variant="entry"
            tone="away"
            onClick={pressField}
            className="h-11 min-w-0 flex-1 rounded-(--control-radius) border border-line-field bg-layer-card px-3 py-0 text-callout"
            data-testid={variant === "page" ? "artifact-phone-talk-input" : "artifact-phone-sheet-talk-input"}
          >
            <span className="min-w-0 truncate">{placeholder}</span>
          </ListRow>
          <ArtifactPhoneTalkMic onPress={pressMic} />
        </div>
      </div>
    </div>
  );
}

/**
 * The one-line keyboard-attached reply box opened when tapping the phone talk bar.
 * Shares `ArtifactCommentBox` (`barClose`) with #1431's selection reply box: closing with
 * typed words saves them as a draft, and Android hugs the container bottom while iOS lifts
 * by `visualViewport` (`useSoftKeyboardBox`).
 *
 * When opened from the Comments bottom sheet (`placement="sheet"`), it renders inline in the
 * sheet's footer instead of portaling at `z-app` outside the modal `Drawer`, so it stays above
 * the sheet surface and inside Base UI's modal focus scope (#proj-workspace:#519).
 */
export function ArtifactPhoneTalkComposer({
  author,
  viewer,
  placement = "page",
}: {
  author: ArtifactShownActor;
  viewer: () => HTMLElement | null;
  placement?: ArtifactPhoneTalkComposerPlacement;
}) {
  const { formatMessage } = useIntl();
  const talk = useArtifactPhoneTalk();
  const ownDoc = useOwnerDocument();
  const portalRoot = usePortalContainer() ?? ownDoc.body;
  const pagePlace = useWholePagePlace();
  const draftOption = useDraftOptionAt(LIST_ON_ARTIFACT, pagePlace.place);
  const placeholder = useTalkPlaceholder(author);

  const open = Boolean(talk?.enabled && talk.composerPlacement === placement);
  const closeComposer = talk?.closeComposer;
  const noteSentComment = talk?.noteSentComment;
  const reportTalkEvent = talk?.reportTalkEvent;

  const ownText = useRef(false);
  const keep = useRef<(() => ArtifactCommentBoxKeep) | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const [barEl, setBarEl] = useState<HTMLDivElement | null>(null);
  const bindBar = useCallback((el: HTMLDivElement | null) => {
    barRef.current = el;
    setBarEl(el);
  }, []);

  const keyboard = useSoftKeyboardBox(open && barEl !== null);

  const finishClose = useCallback((restoreFocus: boolean) => {
    ownText.current = false;
    closeComposer?.();
    if (!restoreFocus) return;
    queueMicrotask(() => {
      const active = ownDoc.activeElement;
      if (!active || active === ownDoc.body || barRef.current?.contains(active)) {
        viewer()?.focus({ preventScroll: true });
      }
    });
  }, [closeComposer, ownDoc, viewer]);

  const dismiss = useCallback((by?: DismissBy | "closed") => {
    if (ownText.current) keep.current?.();
    finishClose(by !== "press" && by !== "externalPress");
  }, [finishClose]);

  const dismissHere = useCallback(() => { dismiss("closed"); }, [dismiss]);

  const { signal } = useDismissable(open, {
    surface: TALK_COMPOSER_SURFACE,
    element: () => barEl,
    close: dismiss,
  });

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || isInputMethodKey(event) || event.key !== "Escape") return;
    event.stopPropagation();
    if (signal("escape", event.nativeEvent)) event.preventDefault();
  }, [signal]);

  const onOwnText = useCallback((own: boolean) => {
    ownText.current = own;
  }, []);

  const onPosted = useCallback((comment: ArtifactComment) => {
    noteSentComment?.(comment.id);
    reportTalkEvent?.("sent");
  }, [noteSentComment, reportTalkEvent]);

  const onDone = useCallback(() => {
    finishClose(true);
  }, [finishClose]);

  if (!open) return null;

  const inline = placement === "sheet";
  const box = (
    <div
      ref={bindBar}
      role="group"
      aria-label={formatMessage({ id: "artifacts.comments.boxLabel" })}
      onKeyDown={onKeyDown}
      onFocus={pagePlace.ask}
      style={!inline && keyboard ? { bottom: `${keyboard.inset}px` } : undefined}
      className={inline
        ? `shrink-0 border-t border-line-seam bg-layer-popover px-2.5 pt-2 text-foreground ${ON_SHEET_SURFACE_CLASS} ${
          keyboard ? "pb-2" : "pb-[max(0.5rem,env(safe-area-inset-bottom))]"
        }`
        : `fixed inset-x-0 bottom-0 z-app border-t border-line-seam bg-layer-popover px-2.5 pt-2 text-foreground shadow-float ${
          keyboard ? "pb-2" : "pb-[max(0.5rem,env(safe-area-inset-bottom))]"
        }`}
      data-testid="artifact-phone-talk-composer"
      data-placement={placement}
      data-above-keyboard={keyboard !== null || undefined}
    >
      <ArtifactCommentBox
        mode={TALK_BAR_MODE}
        draftOption={draftOption}
        guardsPagePlace={false}
        revealSent={null}
        placeholder={placeholder}
        insert={talk?.composerInsert ?? null}
        pagePlace={pagePlace.place}
        onOwnText={onOwnText}
        onPosted={onPosted}
        onDone={onDone}
        keepRef={keep}
        barClose={dismissHere}
      />
    </div>
  );

  return inline ? box : createPortal(box, portalRoot);
}
