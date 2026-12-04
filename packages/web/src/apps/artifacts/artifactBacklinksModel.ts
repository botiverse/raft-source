import type { ArtifactBacklinkMessage, ArtifactKind, ArtifactMessageTask, ArtifactWebBacklinks } from "@botiverse/raft-shared";

import { isArtifactDrawnKind } from "./artifactDrawnKind";
import type { ArtifactHostConversation } from "./artifactShareHost";

/**
 * "Linked from" (#proj-workspace:#336 step 2, Kirby's design): what links to the Artifact shown, from
 * the backlinks route (useArtifactBacklinks), as the viewer says it. Pure: the parts a test can pin.
 */

/** How many rows a group lists before its "Show all N" (which shows the page, at most ARTIFACT_BACKLINKS_PAGE_LIMIT). */
export const BACKLINKS_FIRST_ROWS = 5;

/** The largest count said as a number; past it (or past the server's count) it is "999+". */
const BACKLINKS_COUNT_SHOWN_MAX = 999;

/** A count as "Linked from N" says it: the number, or "999+" past 999 or where the server stopped counting (`capped`). */
export function backlinksCountText(count: number, capped: boolean): string {
  return capped || count > BACKLINKS_COUNT_SHOWN_MAX ? `${BACKLINKS_COUNT_SHOWN_MAX}+` : String(count);
}

/** The discussion a message is in: its thread (by the message it hangs off), or itself outside one. */
const discussionKey = (message: ArtifactBacklinkMessage): string =>
  message.task
    ? `${message.conversationId}:task:${message.task.taskId}:${message.messageId}`
    : `${message.conversationId}:${message.threadRootId ?? message.messageId}`;

/** How many discussions `messages` are in (a thread once, a message outside a thread its own): what "Linked from" counts. */
export function countBacklinkDiscussions(messages: readonly ArtifactBacklinkMessage[]): number {
  return new Set(messages.map(discussionKey)).size;
}

/**
 * How many link the Artifact as this reader is shown it, both groups together: the documents' count,
 * and the discussions' (the server counts discussions, a thread once: #proj-workspace:#401) less those
 * on the page the reader's own channel list can't name (`named`: how many discussions of
 * `discussions.items` it names, countBacklinkDiscussions of namedBacklinkMessages), so the count says
 * what the list lists and never how many references the reader can't see (Kirby). When the page has
 * discussions and the reader can name none of them, those past the page are not counted either: they
 * are most likely unnamed too, and counting them would say the list holds more than it shows (Kirby).
 * `capped` when either group's count stopped at the server's cap (the discussions' only while they are
 * counted): the count then says "999+" (backlinksCountText).
 */
export function backlinksTotal(backlinks: ArtifactWebBacklinks, named: number): { count: number; capped: boolean } {
  const { documents, discussions } = backlinks;
  const onPage = countBacklinkDiscussions(discussions.items);
  const unnamed = Math.max(0, onPage - named);
  const discussionCount = onPage > 0 && named === 0 ? 0 : Math.max(named, discussions.total - unnamed);
  return { count: documents.total + discussionCount, capped: documents.capped || (discussionCount > 0 && discussions.capped) };
}

/**
 * Whether the viewer says anything: there are rows to list, the documents and the discussions the
 * reader's own channel list names (`named`: how many, as backlinksTotal's), so the strip and the title's chip never open onto
 * nothing (a group's `items` can be fewer than its count: an item that stopped linking it since it
 * was counted is left out; a discussion in a conversation the reader's list can't name, too).
 * Loading, a failure and an empty answer (null or none) say nothing.
 */
export function backlinksShown(backlinks: ArtifactWebBacklinks | null, named: number): backlinks is ArtifactWebBacklinks {
  if (!backlinks) return false;
  return backlinks.documents.items.length + named > 0 && backlinksTotal(backlinks, named).count > 0;
}

/**
 * Where "Linked from" goes for the file shown: `below`, directly under the content, where Raft draws
 * it itself (a csv, text, an image: the content scrolls in Raft); else `strip`, a strip at the
 * content's foot outside the frame (an HTML page, Markdown or a PDF scrolls inside its frame, which
 * must never hold it: the page's scripts would read it), as for No preview. `fileKind` null: no file.
 * As ArtifactContent decides how the file shown is drawn (`entry`: the version's entry, drawn by
 * `entryKind`; else by its own kind).
 */
export type ArtifactBacklinksPlace = "below" | "strip";

export function backlinksPlace(entryKind: ArtifactKind, fileKind: ArtifactKind | null, entry: boolean): ArtifactBacklinksPlace {
  if (fileKind === null) return "strip";
  return isArtifactDrawnKind(entry ? entryKind : fileKind) ? "below" : "strip";
}

/**
 * A group's rows as listed: the first BACKLINKS_FIRST_ROWS, or all the page's once "Show all" was
 * pressed (`all`); `more`: how many "Show all N" says (the rows it shows), 0 when there is no more.
 */
export function backlinksRows<T>(items: readonly T[], all: boolean): { rows: readonly T[]; more: number } {
  if (all || items.length <= BACKLINKS_FIRST_ROWS) return { rows: items, more: 0 };
  return { rows: items.slice(0, BACKLINKS_FIRST_ROWS), more: items.length };
}

/** A discussion with the conversation it is in, as the reader's own list names it. */
export interface NamedBacklinkMessage {
  message: ArtifactBacklinkMessage;
  conversation: ArtifactHostConversation;
}

/**
 * The discussions the reader's own channel list can name (`nameOf`: the share host's), in order; a
 * message in a conversation it can't name is left out (never an id, never a name from anywhere else).
 */
export function namedBacklinkMessages(
  items: readonly ArtifactBacklinkMessage[],
  nameOf: (conversationId: ArtifactBacklinkMessage["conversationId"]) => ArtifactHostConversation | null,
): NamedBacklinkMessage[] {
  const named: NamedBacklinkMessage[] = [];
  for (const message of items) {
    const conversation = nameOf(message.conversationId);
    if (conversation) named.push({ message, conversation });
  }
  return named;
}

/** How many of a thread's replies a discussion lists before its "N more". */
export const BACKLINKS_FIRST_REPLIES = 3;

/**
 * One discussion (#proj-workspace:#401, xxchan): a top-level message and the thread under it, the unit a reader
 * looks for ("where is this talked about"), not each message that carries the link. It is named by the message
 * that opened it, as message search names a thread by its parent: `opening` when that message links the Artifact
 * itself (it is a row of the answer, with its sender), else `root` (what a reply says of the message its thread
 * hangs off, its text only: a title, not a reference; null where the answer doesn't say). `replies`: the thread's
 * replies that link it, newest first.
 */
export interface BacklinkDiscussion {
  key: string;
  conversation: ArtifactHostConversation;
  /** The task conversation this message lives in, when it is a task conversation's message. */
  task?: ArtifactMessageTask;
  /** The message the discussion hangs off: the thread's root, or the lone message itself. */
  rootId: string;
  opening: NamedBacklinkMessage | null;
  root: NonNullable<ArtifactBacklinkMessage["threadRoot"]> | null;
  replies: NamedBacklinkMessage[];
}

/**
 * The discussions of `named` (newest first as the route answers), each where its newest linking message is: a
 * thread's replies together with the message that opened it when that links the Artifact too, every other
 * message a discussion of its own.
 */
export function groupBacklinkDiscussions(named: readonly NamedBacklinkMessage[]): BacklinkDiscussion[] {
  const discussions: BacklinkDiscussion[] = [];
  const byKey = new Map<string, BacklinkDiscussion>();
  for (const item of named) {
    const { message } = item;
    const rootId = message.threadRootId ?? message.messageId;
    const key = discussionKey(message);
    let discussion = byKey.get(key);
    if (!discussion) {
      discussion = {
        key,
        conversation: item.conversation,
        ...(message.task ? { task: message.task } : {}),
        rootId,
        opening: null,
        root: null,
        replies: [],
      };
      byKey.set(key, discussion);
      discussions.push(discussion);
    }
    if (message.threadRootId) {
      discussion.replies.push(item);
      discussion.root ??= message.threadRoot ?? null;
    } else {
      discussion.opening = item;
    }
  }
  return discussions;
}

/** True when a discussion contains the Artifact's original message (`isOrigin`). */
export function isOriginBacklinkDiscussion(discussion: BacklinkDiscussion): boolean {
  return discussion.opening?.message.isOrigin === true || discussion.replies.some((item) => item.message.isOrigin === true);
}

/**
 * Splits grouped discussions into the pinned original message(s) — always shown
 * first in Linked from, ahead of both Documents and Discussions (raft-design
 * artifact.md "Linked from", #proj-mobile:#366) — and the remaining discussions.
 */
export function partitionBacklinkDiscussions(discussions: readonly BacklinkDiscussion[]): {
  origin: BacklinkDiscussion[];
  others: BacklinkDiscussion[];
} {
  const origin: BacklinkDiscussion[] = [];
  const others: BacklinkDiscussion[] = [];
  for (const discussion of discussions) {
    if (isOriginBacklinkDiscussion(discussion)) origin.push(discussion);
    else others.push(discussion);
  }
  return { origin, others };
}

/** How many messages of a discussion link the Artifact. */
export function backlinkDiscussionCount(discussion: BacklinkDiscussion): number {
  return discussion.replies.length + (discussion.opening ? 1 : 0);
}

/**
 * Fallback copy when a backlink row has an empty excerpt: an attachment origin that does not link
 * the Artifact in its own text (`linksIt !== true`) says "Shared a file"; every linking message
 * (including a bare-link share/link origin, or an attachment origin whose text also links it) says
 * "Shared the link".
 */
export function backlinkEmptyFallback(message: Pick<ArtifactBacklinkMessage, "isOrigin" | "originVia" | "linksIt">): "link" | "file" {
  return message.isOrigin && message.originVia === "attachment" && message.linksIt !== true ? "file" : "link";
}

function newestBacklinkMessage(items: readonly NamedBacklinkMessage[]): NamedBacklinkMessage | null {
  let newest: NamedBacklinkMessage | null = null;
  for (const item of items) {
    if (!newest || item.message.createdAt > newest.message.createdAt) newest = item;
  }
  return newest;
}

function messageLinksArtifact(message: Pick<ArtifactBacklinkMessage, "isOrigin" | "originVia" | "linksIt">): boolean {
  if (message.linksIt !== undefined) return message.linksIt;
  return !(message.isOrigin && message.originVia === "attachment");
}

/**
 * Pure presentation layout for one discussion group (#proj-workspace:#426):
 * - When a thread reply is the Artifact's original message (`isOrigin`), the group header is always
 *   the thread title row (never duplicating the opening message as both title and reply) and the
 *   origin reply is pinned first among replies.
 * - The thread title row opens the newest message in the thread that actually links the Artifact
 *   (including a linking opening message), falling back to the newest reply when only a non-linking
 *   origin is present.
 */
export interface BacklinkDiscussionLayout {
  headerOpening: NamedBacklinkMessage | null;
  threadTitle: string;
  replies: readonly NamedBacklinkMessage[];
  headerTarget: NamedBacklinkMessage | null;
}

export function resolveBacklinkDiscussionLayout(discussion: BacklinkDiscussion): BacklinkDiscussionLayout {
  const { opening, root, replies } = discussion;
  const originReply = replies.find((item) => item.message.isOrigin) ?? null;

  if (!originReply) {
    const headerTarget = opening
      ?? newestBacklinkMessage(replies.filter((item) => messageLinksArtifact(item.message)))
      ?? newestBacklinkMessage(replies);
    return {
      headerOpening: opening,
      threadTitle: root?.excerpt ?? "",
      replies,
      headerTarget,
    };
  }

  // Opening message serves solely as the thread title when a reply is the origin (never duplicated in replies).
  const otherReplies = replies
    .filter((item) => item !== originReply)
    .sort((a, b) => (a.message.createdAt < b.message.createdAt ? 1 : a.message.createdAt > b.message.createdAt ? -1 : 0));
  const orderedReplies = [originReply, ...otherReplies];
  const linkingCandidates = [
    ...(opening && messageLinksArtifact(opening.message) ? [opening] : []),
    ...orderedReplies.filter((item) => messageLinksArtifact(item.message)),
  ];
  const headerTarget = newestBacklinkMessage(linkingCandidates) ?? newestBacklinkMessage(orderedReplies);

  return {
    headerOpening: null,
    threadTitle: opening ? opening.message.excerpt : (root?.excerpt ?? ""),
    replies: orderedReplies,
    headerTarget,
  };
}
