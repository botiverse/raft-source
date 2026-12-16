import { useCallback, useId, useMemo } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { MapPinOff } from "lucide-react";
import { Badge, Button } from "@botiverse/raft-ui";
import { CommentCard, CommentCardMeta, CommentCardTrigger, CommentEntryHeader, CommentEntryTime } from "@botiverse/raft-ui/wip";
import type { ArtifactComment, ArtifactCommentId } from "@botiverse/raft-shared";

import { formatRelativeTime } from "../../utils/relativeTime";
import { isTextEditableElement } from "../../utils/keyboardShortcuts";
import { AnchorMeta, AtPage, CommentPage } from "./ArtifactActorParts";
import { ArtifactActorTrigger } from "./ArtifactActorLink";
import ArtifactCommentBox from "./ArtifactCommentBox";
import { CommentItem } from "./ArtifactCommentItem";
import { anchorOf } from "./artifactComments";
import type { ArtifactCommentThread } from "./artifactComments";
import { commentFirstLine, threadComments } from "./artifactCommentListOrder";
import type { ArtifactCommentSort } from "./artifactCommentListOrder";
import { useArtifactComments } from "./ArtifactCommentsContext";
import { useArtifactPhoneTalk } from "./artifactPhoneTalkContext";
import { useAnchorFound } from "./artifactAnchorStatus";
import { PendingReplyDraft, usePendingReplies } from "./ArtifactPendingReplies";
import { useReplyDraftOption } from "./useDraftOption";
import { artifactActorName } from "./artifactFacts";
import { isInputMethodKey } from "./artifactInputMethodKey";
import { ArtifactSearchMarks } from "./ArtifactSearchMarks";
import { ResolveButton, ResolvedBy } from "./ArtifactThreadResolution";
import { useThreadResolution } from "./useThreadResolution";

const NO_TERMS: readonly string[] = [];

/**
 * A thread's card in the comment list (approved prototype, RULES). Collapsed (a thread of two
 * comments or more, until the reader expands it): each comment the reader has seen on one line
 * (avatar, name, the first line of its words, when), then a "New replies N" divider and the new
 * ones in full; a press anywhere on it, or Enter or Space (DS CommentCardTrigger over the card),
 * expands it. Expanded: every comment in full, who resolved it and when, Reply, Resolve or Reopen,
 * and Collapse (Esc too, but where a box or a menu took the key first); the divider stays before
 * what was new when it expanded, and goes once it collapses (all seen). A thread of one comment is
 * always whole, with no Collapse. The anchor line says where it is: in Last updated, which has no
 * groups, also what it is on (the whole Artifact, a file) and, with several files, which file.
 * While the list is searched, the comments that match mark the words searched for (`highlight`, `matching`).
 */
export function ThreadCard({
  thread,
  sort,
  manyFiles,
  expanded,
  single,
  newIds,
  editing,
  replyOffered,
  onReplied,
  onEdit,
  onStopEditing,
  onDelete,
  onResolved,
  onExpand,
  onCollapse,
  highlight,
  matching,
}: {
  thread: ArtifactCommentThread;
  sort: ArtifactCommentSort;
  /** The Artifact has more than one file (Last updated names a card's file on its anchor line). */
  manyFiles: boolean;
  /** Shown whole (always, for a thread of one comment). */
  expanded: boolean;
  single: boolean;
  /** The comments after the "New replies" divider (useArtifactCommentList `newIn`). */
  newIds: readonly ArtifactCommentId[];
  editing: ArtifactCommentId | null;
  /** Whether a standing reply box is offered when this thread is selected (A/B, not C). */
  replyOffered: boolean;
  /** Called once a reply posts from this card's standing box so the thread stays expanded. */
  onReplied: (thread: ArtifactCommentThread) => void;
  onEdit: (id: ArtifactCommentId) => void;
  onStopEditing: (id: ArtifactCommentId, wanted?: () => boolean) => void;
  onDelete: (comment: ArtifactComment) => void;
  /** Resolve or Reopen changed it (#249): resolved now, or open. */
  onResolved: (threadId: ArtifactCommentId, resolved: boolean, wanted: () => boolean) => void;
  onExpand: (thread: ArtifactCommentThread) => void;
  onCollapse: (thread: ArtifactCommentThread) => void;
  /** The comment list's search words, folded (artifactCommentSearch); empty: not searching. */
  highlight: readonly string[];
  /** The comments that match them (each word in one comment): only these are marked. Null: not searching. */
  matching: ReadonlySet<ArtifactCommentId> | null;
}) {
  const { formatMessage } = useIntl();
  const comments = useArtifactComments();
  const talk = useArtifactPhoneTalk();
  const resolution = useThreadResolution(thread, onResolved);
  const anchor = anchorOf(thread.first);
  const pending = usePendingReplies(thread);
  const found = useAnchorFound(thread.first);
  const metaId = useId();
  const active = comments?.activeThreadId === thread.id;
  const setActive = comments?.setActiveThreadId;
  const activate = useCallback(() => setActive?.(thread.id), [setActive, thread.id]);
  const editingInThread = editing !== null && (thread.root?.id === editing || thread.replies.some((c) => c.id === editing));
  const canReply = expanded && active && replyOffered && Boolean(comments?.data.capabilities.comment) && !editingInThread;
  // Under a placeholder (the comment it answers is on an earlier page), a reply answers the first reply.
  const replyTo = thread.root ?? thread.first;
  const replyMode = useMemo(() => ({ kind: "new" as const, target: replyTo.target, replyTo }), [replyTo]);
  const { draftOption } = useReplyDraftOption(canReply ? replyTo : null);
  const onReplyPosted = useCallback((comment: ArtifactComment) => {
    onReplied(thread);
    if (!talk?.enabled) return;
    talk.noteSentComment(comment.id);
    talk.reportTalkEvent("sent", "list");
  }, [onReplied, thread, talk]);
  const expand = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onExpand(thread);
  }, [onExpand, thread]);
  const collapse = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onCollapse(thread);
  }, [onCollapse, thread]);
  // Esc collapses an expanded multi-comment thread, or deselects an active single-comment thread
  // (closing its standing reply box so the list's foot box returns), unless a box, menu or IME took it first.
  const keyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || !expanded || event.defaultPrevented || isInputMethodKey(event)) return;
    const target = event.target as Element;
    if (!event.currentTarget.contains(target) || isTextEditableElement(target)) return;
    if (!single) {
      event.preventDefault();
      event.stopPropagation();
      onCollapse(thread);
      return;
    }
    if (active) {
      event.preventDefault();
      event.stopPropagation();
      setActive?.(null);
    }
  }, [expanded, single, active, onCollapse, setActive, thread]);

  // Where it is. Under the list's groups (Page order) the group says what it is on; without them, the line does.
  // Then the page it was written at, where known (Porthole P155).
  const target = thread.first.target;
  const page = thread.first.place;
  const onPath = target.scope === "file" ? target.path : null;
  const inFile = sort === "updated" && manyFiles && target.scope === "file" ? target.path : null;
  const place = anchor ? (
    <span className="min-w-0 truncate">
      {inFile !== null
        ? formatMessage({ id: "artifacts.comments.anchorInFile" }, { path: <span className="font-mono">{inFile}</span>, place: <AnchorMeta anchor={anchor} found={found} place={page} onPath={onPath} /> })
        : <AnchorMeta anchor={anchor} found={found} place={page} onPath={onPath} />}
    </span>
  ) : sort === "updated" ? (
    target.scope === "file"
      ? <span className="min-w-0 truncate"><AtPage place={page} onPath={onPath}><span className="font-mono">{target.path}</span></AtPage></span>
      : <span className="min-w-0 truncate"><AtPage place={page}>{formatMessage({ id: "artifacts.comments.groupArtifact" })}</AtPage></span>
  ) : page ? <span className="min-w-0 truncate"><CommentPage place={page} onPath={onPath} /></span> : null;
  const resolvedTag = resolution.resolved ? (
    <Badge appearance="outline" variant="success" className="shrink-0" data-testid="artifact-comment-resolved-tag">
      {formatMessage({ id: "artifacts.comments.resolvedTag" })}
    </Badge>
  ) : null;

  const marksIn = (c: ArtifactComment) => (matching?.has(c.id) ? highlight : NO_TERMS);
  const newSet = new Set(newIds);
  const all = threadComments(thread);
  const firstNew = all.findIndex((c) => newSet.has(c.id));
  const entries: ReactNode[] = [];
  let lines: ArtifactComment[] = [];
  const flush = () => {
    if (lines.length > 0) entries.push(<div key={`lines:${lines[0]!.id}`} className="flex flex-col gap-1">{lines.map((c) => <OneLineEntry key={c.id} comment={c} highlight={marksIn(c)} />)}</div>);
    lines = [];
  };
  all.forEach((c, index) => {
    if (index === firstNew) {
      flush();
      entries.push(<NewRepliesDivider key="new" count={newSet.size} wholeThread={index === 0} />);
    }
    if (expanded || (firstNew >= 0 && index >= firstNew)) {
      flush();
      entries.push(<CommentItem key={c.id} comment={c} editing={editing === c.id} onEdit={onEdit} onStopEditing={onStopEditing} onDelete={onDelete} highlight={marksIn(c)} />);
    } else lines.push(c);
  });
  flush();

  return (
    <CommentCard
      active={active}
      aria-current={active || undefined}
      tabIndex={-1}
      onClick={activate}
      onFocus={activate}
      onKeyDown={keyDown}
      data-thread-id={thread.id}
      data-testid="artifact-comment-thread"
      data-expanded={expanded || undefined}
      className="outline-none"
    >
      {expanded ? null : (
        <CommentCardTrigger
          aria-label={formatMessage({ id: "artifacts.comments.expandThread" }, { name: artifactActorName(thread.first.author, formatMessage) })}
          aria-expanded={false}
          aria-describedby={place ? metaId : undefined}
          onClick={expand}
          data-testid="artifact-comment-thread-expand"
        />
      )}
      {place && anchor && expanded ? (
        // A button: from the keyboard too, it makes this the thread being read (its passage takes the active highlight).
        // raft-ui's CommentCardMeta draws a button render as clickable text: the hover underline and the focus ring.
        <CommentCardMeta render={<button type="button" />} onClick={activate} data-testid="artifact-comment-anchor" data-found={found ? "true" : "false"}>
          {found ? null : <MapPinOff aria-hidden />}
          {place}
          {resolvedTag}
        </CommentCardMeta>
      ) : place || resolvedTag ? (
        // Collapsed, the whole card is its button: the line is words under it.
        <CommentCardMeta id={metaId} data-testid={anchor ? "artifact-comment-anchor" : "artifact-comment-where"} data-found={anchor ? (found ? "true" : "false") : undefined}>
          {anchor && !found ? <MapPinOff aria-hidden /> : null}
          {place}
          {resolvedTag}
        </CommentCardMeta>
      ) : null}
      {thread.root ? null : (
        <p className="text-callout text-foreground-hint italic" data-testid="artifact-comment-earlier-placeholder">
          {formatMessage({ id: "artifacts.comments.replyToEarlier" })}
        </p>
      )}
      {entries}
      {expanded ? pending.map((draft) => <PendingReplyDraft key={draft.id} draft={draft} thread={thread} />) : null}
      {expanded && resolution.resolved ? <ResolvedBy root={thread.root!} /> : null}
      {expanded && (resolution.may || !single) ? (
        <div className="flex flex-wrap items-center gap-1">
          <ResolveButton resolution={resolution} />
          {single ? null : (
            <Button variant="ghost" size="md" aria-expanded onClick={collapse} className="ms-auto text-foreground-muted" data-testid="artifact-comment-thread-collapse">
              {formatMessage({ id: "artifacts.comments.collapse" })}
            </Button>
          )}
        </div>
      ) : null}
      {/* Selected thread always shows a standing reply box, matching the margin & popover cards (#proj-workspace:#447). */}
      {canReply ? (
        <ArtifactCommentBox
          key={draftOption ? "drafts" : "post"}
          mode={replyMode}
          draftOption={draftOption}
          onPosted={onReplyPosted}
          inCard
        />
      ) : null}
    </CommentCard>
  );
}

/**
 * A seen comment of a collapsed thread, on one line (raft-ui has no part for it): CommentEntryHeader's
 * row (avatar, name, when) with the first line of its words between name and time, muted and cut;
 * the search words marked in the name and the line.
 */
function OneLineEntry({ comment, highlight }: { comment: ArtifactComment; highlight: readonly string[] }) {
  const { formatMessage, locale } = useIntl();
  if (comment.deletedAt) {
    return (
      <CommentEntryHeader data-testid="artifact-comment-line" data-comment-id={comment.id}>
        <span className="min-w-0 flex-1 truncate text-callout text-foreground-hint italic">{formatMessage({ id: "artifacts.comments.deleted" })}</span>
      </CommentEntryHeader>
    );
  }
  const images = comment.images?.length ?? 0;
  const line = commentFirstLine(comment) || (images > 0 ? formatMessage({ id: "artifacts.activity.images" }, { count: images }) : "");
  return (
    <CommentEntryHeader data-testid="artifact-comment-line" data-comment-id={comment.id}>
      <ArtifactActorTrigger actor={comment.author} context="comment-entry" className="relative z-raised shrink-0" authorClassName="shrink-0">
        <ArtifactSearchMarks text={artifactActorName(comment.author, formatMessage)} terms={highlight} />
      </ArtifactActorTrigger>
      <span className="min-w-0 flex-1 truncate text-callout text-foreground-muted"><ArtifactSearchMarks text={line} terms={highlight} /></span>
      <CommentEntryTime dateTime={comment.createdAt} className="ms-auto ps-1">{formatRelativeTime(comment.createdAt, locale) ?? ""}</CommentEntryTime>
    </CommentEntryHeader>
  );
}

/**
 * Where a thread's new comments start (new UI): a yellow rule either side of "N new replies", or
 * "N new comments" when the thread itself is new (its first comment is unseen).
 */
function NewRepliesDivider({ count, wholeThread }: { count: number; wholeThread: boolean }) {
  const { formatMessage } = useIntl();
  const label = formatMessage({ id: wholeThread ? "artifacts.comments.newComments" : "artifacts.comments.newReplies" }, { count });
  return (
    <div role="separator" aria-label={label} className="flex items-center gap-2 py-0.5" data-testid="artifact-comment-new-divider">
      <span aria-hidden className="h-[1.5px] flex-1 bg-brand" />
      <span aria-hidden className="shrink-0 font-mono text-mono-meta font-bold text-foreground">{label}</span>
      <span aria-hidden className="h-[1.5px] flex-1 bg-brand" />
    </div>
  );
}
