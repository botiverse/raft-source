import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import type { MouseEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { Badge, ListRow, ListRowDescription, ListRowMeta, ListRowTitle, TextLink } from "@botiverse/raft-ui";
import type { ArtifactCard, ArtifactHome } from "@botiverse/raft-shared";
import { ThreadIcon } from "@botiverse/ricons";

import AvatarSlot from "../../components/ui/AvatarSlot";
import { formatShortRelativeTime } from "../../utils/relativeTime";
import { formatTaskConversationRef } from "../../utils/taskConversation";
import { ArtifactActorAvatar } from "./ArtifactActorParts";
import { BACKLINKS_FIRST_REPLIES, BACKLINKS_FIRST_ROWS, backlinkEmptyFallback, backlinksRows, groupBacklinkDiscussions, partitionBacklinkDiscussions, resolveBacklinkDiscussionLayout } from "./artifactBacklinksModel";
import type { BacklinkDiscussion, NamedBacklinkMessage } from "./artifactBacklinksModel";
import { useArtifactHomeText } from "./ArtifactCardParts";
import { artifactActorName } from "./artifactFacts";
import { artifactUrl } from "./artifactLinks";
import { KindGlyph } from "./ArtifactMessageCard";
import { rememberArtifactCard } from "./artifactOpenIntent";
import { artifactShareHost } from "./artifactShareHost";
import { isPlainPrimaryClick, openArtifactInPlace } from "./openArtifactInPlace";
import { ArtifactMessageOpeningContext } from "./useArtifactBacklinks";

/**
 * What "Linked from" lists (#proj-workspace:#336 step 2, Kirby's design), the same wherever it is
 * drawn (the strip's section, its phone sheet, the block under content Raft draws): two groups,
 * Documents (other Artifacts whose current version links this one) and Discussions (chat messages
 * that link it), each its first BACKLINKS_FIRST_ROWS rows and "Show all N" for the rest of the page
 * the route answered (at most ARTIFACT_BACKLINKS_PAGE_LIMIT). A group with nothing to list is left out.
 *
 * - A document is drawn with the message card's parts (KindGlyph, its title, where it lives, who and
 *   how long ago, as the cards' lists say it) and opens as an Artifact link in Raft does: a plain click in
 *   place (openArtifactInPlace), Cmd/Ctrl, Shift and middle clicks its own page (the link's address).
 * - Discussions are listed by discussion, not by message (#proj-workspace:#401, xxchan): a reader asks where the
 *   Artifact is talked about, and a thread that links it four times is one place. A message that links it is a row
 *   with its sender (who, what it says, how long ago), on one line where search gives a hit two: a search hit's
 *   text is why it was found, here every row is found for the same link. A thread's linking replies sit under the
 *   message that opened it, the first BACKLINKS_FIRST_REPLIES and "N more replies": that message as a reference
 *   itself when it links the Artifact too, else as the thread's title, as message search titles a thread by its
 *   parent (Discussion). Where is the conversation as the reader's own channel list names it, in the documents'
 *   words for where something lives ("#design", "Direct message with Niko"); a sender Raft names no one here
 *   (`author` null) is "Someone" with a person's placeholder. A row opens its message in its conversation (its
 *   thread for a reply) and highlights it; a message in a conversation the reader's list can't name is left out
 *   (never an id, never a name from anywhere else): `discussions` are only those it names (ArtifactBacklinksProvider),
 *   which the count counts too. The Artifact's original message (`isOrigin`, #proj-workspace:#426) is always placed
 *   first in its group (and its group first in the list) with an "Original message" badge; a thread's title row still
 *   opens the newest linking message in that thread.
 * - Both say how long ago in one short form ("2h ago"), in the rows' meta size.
 *
 * `from`: the element an Artifact opens from (findArtifactPlace), where the rows are in a portal
 * (the phone's sheet): the strip in the viewer. `onOpened`: after a row opened something (the sheet closes).
 */
export function ArtifactBacklinksList({ documents, discussions, from, onOpened }: {
  documents: readonly ArtifactCard[];
  discussions: readonly NamedBacklinkMessage[];
  from?: () => HTMLElement | null;
  onOpened?: () => void;
}) {
  const { origin, others } = useMemo(
    () => partitionBacklinkDiscussions(groupBacklinkDiscussions(discussions)),
    [discussions],
  );
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="artifact-backlinks-list">
      {origin.length > 0 ? (
        <ul className="-mx-5 m-0 flex list-none flex-col gap-0.5 p-0" data-testid="artifact-backlinks-origin">
          {origin.map((discussion) => <Discussion key={discussion.key} discussion={discussion} onOpened={onOpened} />)}
        </ul>
      ) : null}
      {documents.length > 0 ? <Documents cards={documents} from={from} onOpened={onOpened} /> : null}
      {others.length > 0 ? <Discussions discussions={others} onOpened={onOpened} /> : null}
    </div>
  );
}

/** Every row of a group, a document's or a discussion's (each its ListRow: the link or button itself). */
const BACKLINK_ROW = "[data-backlink-row]";

/** A row: raft-ui's ListRow as a list cell (its hover, press and focus on one inset shape), slimmer than a 64px row. */
const ROW_CLASS = "gap-2.5 py-1.5";

/**
 * One group: its heading, its rows, then "Show all N" while some are folded. Showing them moves focus
 * to the first row it showed (the button goes away from under it).
 */
function Group({ title, testId, more, onShowAll, children }: {
  title: string;
  testId: string;
  more: number;
  onShowAll: () => void;
  children: ReactNode;
}) {
  const { formatMessage } = useIntl();
  const headingId = useId();
  const listRef = useRef<HTMLUListElement | null>(null);
  // Set by the press: once the rows it showed are drawn (`more` back to 0), the first of them takes focus.
  const focusShown = useRef(false);
  useEffect(() => {
    if (!focusShown.current || more > 0) return;
    focusShown.current = false;
    // The first item it showed: a document's row, or a discussion's opening line.
    listRef.current?.children[BACKLINKS_FIRST_ROWS]?.querySelector<HTMLElement>(BACKLINK_ROW)?.focus();
  }, [more]);
  const showAll = useCallback(() => {
    focusShown.current = true;
    onShowAll();
  }, [onShowAll]);
  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-1" data-testid={`artifact-backlinks-${testId}`}>
      <h3 id={headingId} className="m-0 text-caption font-semibold text-foreground-hint">{title}</h3>
      {/* -mx: a cell's hover and focus reach past its text (its inset and padding), which stays in line with the heading. */}
      <ul ref={listRef} className="-mx-5 m-0 flex list-none flex-col gap-0.5 p-0">{children}</ul>
      {more > 0 ? (
        <div>
          {/* A text button at the rows' meta size, in ink: clearly the way to the rest, not a pale heading. */}
          <TextLink variant="strong" onClick={showAll} className="text-caption" data-testid={`artifact-backlinks-${testId}-all`}>
            {formatMessage({ id: "artifacts.backlinks.showAll" }, { count: more })}
          </TextLink>
        </div>
      ) : null}
    </section>
  );
}

function Documents({ cards, from, onOpened }: { cards: readonly ArtifactCard[]; from?: () => HTMLElement | null; onOpened?: () => void }) {
  const { formatMessage } = useIntl();
  const [all, setAll] = useState(false);
  const showAll = useCallback(() => setAll(true), []);
  const { rows, more } = backlinksRows(cards, all);
  return (
    <Group title={formatMessage({ id: "artifacts.backlinks.documents" })} testId="documents" more={more} onShowAll={showAll}>
      {rows.map((card) => <DocumentRow key={card.id} card={card} from={from} onOpened={onOpened} />)}
    </Group>
  );
}

function DocumentRow({ card, from, onOpened }: { card: ArtifactCard; from?: () => HTMLElement | null; onOpened?: () => void }) {
  const intl = useIntl();
  const homeText = useArtifactHomeText(card.home, card.fromAnotherServer);
  // The link is named by its title, described by its line (the anchor is ListRow's render element).
  const lineId = useId();
  // Where it lives, who it names, when it last changed: as the Artifacts group of search says it (ArtifactSearchHit).
  const line = [homeText, artifactActorName(card.author, intl.formatMessage), formatShortRelativeTime(card.updatedAt, intl.locale)]
    .filter((part): part is string => !!part)
    .join(" · ");
  const open = useCallback((event: MouseEvent<HTMLElement>) => {
    if (!isPlainPrimaryClick(event)) return;
    // Its card is the viewer's header while the viewer data loads, as a message card's is.
    rememberArtifactCard(card);
    if (!openArtifactInPlace({ id: card.id, version: null }, from?.() ?? event.currentTarget, "other")) return;
    event.preventDefault();
    onOpened?.();
  }, [card, from, onOpened]);
  return (
    <li className="min-w-0">
      <ListRow variant="entry" cell render={<a href={artifactUrl(card.id, null)} aria-label={card.title} aria-describedby={line ? lineId : undefined} />} onClick={open} className={ROW_CLASS} data-testid="artifact-backlinks-document" data-backlink-row="" data-artifact-id={card.id}>
        <KindGlyph card={card} />
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="truncate text-callout font-semibold text-foreground">{card.title}</span>
          {line ? <span id={lineId} className="truncate text-caption text-foreground-hint">{line}</span> : null}
        </span>
      </ListRow>
    </li>
  );
}

function Discussions({ discussions, onOpened }: { discussions: readonly BacklinkDiscussion[]; onOpened?: () => void }) {
  const { formatMessage } = useIntl();
  const [all, setAll] = useState(false);
  const showAll = useCallback(() => setAll(true), []);
  const { rows, more } = backlinksRows(discussions, all);
  return (
    <Group title={formatMessage({ id: "artifacts.backlinks.discussions" })} testId="discussions" more={more} onShowAll={showAll}>
      {rows.map((discussion) => <Discussion key={discussion.key} discussion={discussion} onOpened={onOpened} />)}
    </Group>
  );
}

function useConversationText(conversation: BacklinkDiscussion["conversation"], task?: BacklinkDiscussion["task"]): string {
  const home = useMemo<ArtifactHome>(() => ({ kind: "conversation", conversation }), [conversation]);
  const homeText = useArtifactHomeText(home);
  if (task) {
    return formatTaskConversationRef({
      taskNumber: task.taskNumber,
      channelName: conversation.lounge ? null : conversation.name,
      channelType: conversation.type,
      dmPeerName: conversation.dmPeerName,
      loungeAgentName: conversation.loungeAgentName,
    });
  }
  return homeText;
}

function useOpenBacklinkMessage(onOpened?: () => void) {
  const openMessage = artifactShareHost().useOpenMessage();
  const opening = useContext(ArtifactMessageOpeningContext);
  return useCallback((message: NamedBacklinkMessage["message"]) => {
    onOpened?.();
    openMessage(
      { conversationId: message.conversationId, threadRootId: message.threadRootId ?? null, task: message.task ?? null },
      message.messageId,
      opening,
    );
  }, [onOpened, openMessage, opening]);
}

// A reply's line starts where its discussion's text does: past the opening message's avatar (20px) and the row's gap.
const REPLY_INSET = "pl-[calc(var(--cell-inset-x)+var(--cell-pad-x)+30px)]";

/**
 * One discussion: its opening line, then the thread's replies that link the Artifact.
 * - The opening message links the Artifact itself: it is a reference, drawn as one (who, what it says, where, how
 *   long ago), and opens that message.
 * - Only replies link it: the opening message is the thread's title, as message search titles a thread (the thread
 *   mark, its text in the title's weight, where; no sender, no time: those say "this message links it", xxchan), and
 *   it opens the thread at the newest linking reply. Where the answer doesn't say the message (gone, past the
 *   history window, an older server), the title is "Thread".
 */
function Discussion({ discussion, onOpened }: { discussion: BacklinkDiscussion; onOpened?: () => void }) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const where = useConversationText(discussion.conversation, discussion.task);
  const open = useOpenBacklinkMessage(onOpened);
  const [allReplies, setAllReplies] = useState(false);
  const showAllReplies = useCallback(() => setAllReplies(true), []);
  const { headerOpening, threadTitle, replies: groupReplies, headerTarget } = useMemo(
    () => resolveBacklinkDiscussionLayout(discussion),
    [discussion],
  );
  const shown = allReplies ? groupReplies : groupReplies.slice(0, BACKLINKS_FIRST_REPLIES);
  const folded = groupReplies.length - shown.length;
  const openFirst = useCallback(() => { if (headerTarget) open(headerTarget.message); }, [headerTarget, open]);
  const when = headerOpening ? formatShortRelativeTime(headerOpening.message.createdAt, intl.locale) : null;
  return (
    <li className="@container min-w-0" data-testid="artifact-backlinks-discussion-group" data-thread={groupReplies.length > 0 ? "" : undefined}>
      <ListRow variant="entry" cell onClick={openFirst} className={`${ROW_CLASS} items-start`} data-testid={headerOpening ? "artifact-backlinks-discussion" : "artifact-backlinks-thread"} data-backlink-row="" data-message-id={headerTarget?.message.messageId}>
        {headerOpening
          ? <MessageAvatar author={headerOpening.message.author} />
          : <span className="flex h-5 w-5 shrink-0 items-center justify-center"><ThreadIcon width={14} height={14} aria-hidden className="text-foreground-hint" /></span>}
        {/* One line; in a narrow panel (a phone's sheet) where and when drop under the text. */}
        <span className={`grid min-w-0 flex-1 items-baseline gap-x-1.5 text-callout ${headerOpening ? "grid-cols-[auto_minmax(0,1fr)_auto] @max-md:grid-cols-[auto_minmax(0,1fr)]" : "grid-cols-[minmax(0,1fr)_auto] @max-md:grid-cols-1"}`}>
          {headerOpening ? (
            <>
              <MessageWho author={headerOpening.message.author} isOrigin={headerOpening.message.isOrigin} />
              <MessageText excerpt={headerOpening.message.excerpt} fallback={backlinkEmptyFallback(headerOpening.message)} />
            </>
          ) : (
            <ListRowTitle className={TITLE_CLASS} data-testid="artifact-backlinks-thread-title">
              {threadTitle || formatMessage({ id: "artifacts.backlinks.thread" })}
            </ListRowTitle>
          )}
          <ListRowMeta className={`flex items-baseline gap-1 ps-2 @max-md:col-span-full @max-md:ps-0 ${META_CLASS}`}>
            <span className="min-w-0 truncate" data-testid="artifact-backlinks-conversation">{where}</span>
            {when && headerOpening ? <><span aria-hidden>·</span><time dateTime={headerOpening.message.createdAt} className="shrink-0">{when}</time></> : null}
          </ListRowMeta>
        </span>
      </ListRow>
      {shown.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {shown.map((item) => <ReplyRow key={item.message.messageId} item={item} onOpen={open} />)}
        </ul>
      ) : null}
      {folded > 0 ? (
        // A row of its own, where the replies' avatars are: the rest of this thread's replies, shown in place.
        <ListRow variant="entry" cell onClick={showAllReplies} className={`${ROW_CLASS} ${REPLY_INSET} text-caption font-semibold`} data-testid="artifact-backlinks-more-replies">
          {formatMessage({ id: "artifacts.backlinks.moreReplies" }, { count: folded })}
        </ListRow>
      ) : null}
    </li>
  );
}

/** A reply that links the Artifact, on one line under its discussion: who, what it says, how long ago. */
function ReplyRow({ item, onOpen }: { item: NamedBacklinkMessage; onOpen: (message: NamedBacklinkMessage["message"]) => void }) {
  const intl = useIntl();
  const { message } = item;
  const open = useCallback(() => onOpen(message), [message, onOpen]);
  const when = formatShortRelativeTime(message.createdAt, intl.locale);
  return (
    <li className="min-w-0">
      <ListRow variant="entry" cell onClick={open} className={`${ROW_CLASS} ${REPLY_INSET}`} data-testid="artifact-backlinks-discussion" data-backlink-row="" data-message-id={message.messageId}>
        <MessageAvatar author={message.author} />
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5 text-callout">
          <MessageWho author={message.author} isOrigin={message.isOrigin} />
          <MessageText excerpt={message.excerpt} fallback={backlinkEmptyFallback(message)} className="flex-1" />
          {when ? <ListRowMeta className={`shrink-0 ps-2 ${META_CLASS}`}><time dateTime={message.createdAt}>{when}</time></ListRowMeta> : null}
        </span>
      </ListRow>
    </li>
  );
}

// The rows' text is raft-ui's ListRow parts (their inks: the name and a thread's title in the row's ink, what a message
// says one step quieter, where and when quieter still), at this list's sizes: one line of callout text, the meta in the
// documents' caption rather than the part's mono, which sets "3 小时前" too wide beside them.
const TITLE_CLASS = "text-callout";
const META_CLASS = "font-sans text-caption";

function MessageAvatar({ author }: { author: NamedBacklinkMessage["message"]["author"] }) {
  return author
    ? <ArtifactActorAvatar actor={author} context="comment-entry" className="shrink-0" />
    : <AvatarSlot context="comment-entry" type="human" humanPlaceholder className="shrink-0" />;
}

function OriginBadge() {
  const { formatMessage } = useIntl();
  return (
    <Badge appearance="soft" variant="muted" className="shrink-0 self-center" data-testid="artifact-backlinks-origin-badge">
      {formatMessage({ id: "artifacts.backlinks.origin" })}
    </Badge>
  );
}

function MessageWho({ author, isOrigin }: { author: NamedBacklinkMessage["message"]["author"]; isOrigin?: boolean }) {
  const { formatMessage } = useIntl();
  const name = author ? artifactActorName(author, formatMessage) : formatMessage({ id: "artifacts.backlinks.someone" });
  if (!isOrigin) return <ListRowTitle className={`max-w-[12rem] flex-none ${TITLE_CLASS}`}>{name}</ListRowTitle>;
  return (
    <span className="inline-flex min-w-0 flex-none items-center gap-1.5">
      <ListRowTitle className={`max-w-[12rem] flex-none ${TITLE_CLASS}`}>{name}</ListRowTitle>
      <OriginBadge />
    </span>
  );
}

/**
 * What a message says, on one line (ListRowDescription). A message whose excerpt is empty falls back to
 * "Shared the link" (for linking messages and bare-link origins) or "Shared a file" (for an attachment-only origin
 * without a file name), so the row is never a bare name.
 */
function MessageText({ excerpt, fallback, className }: { excerpt: string; fallback: "link" | "file"; className?: string }) {
  const { formatMessage } = useIntl();
  const fallbackId = fallback === "file" ? "artifacts.backlinks.fileOnly" : "artifacts.backlinks.linkOnly";
  return (
    <ListRowDescription className={className} data-link-only={!excerpt ? "" : undefined}>
      {excerpt || formatMessage({ id: fallbackId })}
    </ListRowDescription>
  );
}
