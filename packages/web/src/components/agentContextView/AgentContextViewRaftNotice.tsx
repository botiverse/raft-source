import { Fragment, memo, useId, useMemo } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ChevronDown, ChevronUp, Inbox, Info, ListTodo } from "lucide-react";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockBody,
  CodeBlockHeader,
  CodeBlockPre,
  CodeBlockTitle,
  DescriptionDetails,
  DescriptionItem,
  DescriptionList,
  DescriptionTerm,
} from "@botiverse/raft-ui";
import { Quote } from "@botiverse/raft-ui/wip";
import { MessageIcon } from "@botiverse/ricons";

import type { MessageId } from "../../i18n/messages/en";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import CopyButton from "../ui/CopyButton";
import CopyIconButton from "../ui/CopyIconButton";
import { HighlightedPieces } from "./AgentContextViewText";
import type { PartSearch } from "./AgentContextViewText";
import { sliceAgentContextViewPieces, splitAgentContextViewHits } from "./agentContextViewMessageFilter";
import type { AgentContextViewTextPiece } from "./agentContextViewMessageFilter";
import { formatExternalProviderLabel } from "../message/externalIdentityPresentation";
import { RAFT_FRAME_KINDS, RAFT_HEADER_UNPRINTABLE } from "@botiverse/raft-shared";
import type { RaftAttached, RaftDelivery, RaftFrameKind, RaftNoticeKind, RaftNoticeSegment } from "@botiverse/raft-shared";

type Notice = Exclude<RaftNoticeSegment, { kind: "text" }>;

const ICON: Record<RaftNoticeKind, ReactNode> = {
  inbox: <Inbox aria-hidden />,
  task: <ListTodo aria-hidden />,
  message: <MessageIcon aria-hidden />,
  generic: <Info aria-hidden />,
};

/** A header's `time=` (`2026-11-06 09:41:00Z`, UTC) as a Date; null when it doesn't read. */
function headerTime(value: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value.replace(" ", "T"));
  return Number.isNaN(date.getTime()) ? null : date;
}

function CopyOriginal({ text }: { text: string }) {
  const { formatMessage } = useIntl();
  return (
    <CopyButton text={text} resetKey={text}>
      {({ copied, disabled, onClick, onMouseDown }) => (
        <CopyIconButton
          onClick={onClick}
          onMouseDown={onMouseDown}
          disabled={disabled}
          copied={copied}
          copiedLabel={formatMessage({ id: "agentContextView.notice.copied" })}
          copyLabel={formatMessage({ id: "agentContextView.notice.copy" })}
          className="rounded-chip"
          data-testid="agent-context-view-notice-copy"
        />
      )}
    </CopyButton>
  );
}

/** A notice's parsed fields, as a description list (one per inbox target or task). */
function Fields({ notice }: { notice: Notice }) {
  const { formatMessage } = useIntl();
  const term = (id: MessageId) => formatMessage({ id });
  let groups: Array<Array<[string, string]>>;
  switch (notice.kind) {
    case "inbox":
      groups = notice.targets.map((target) => [
        [term("agentContextView.notice.field.target"), target.target],
        ...(target.pending === null ? [] : [[term("agentContextView.notice.field.unread"), String(target.pending)] as [string, string]]),
        ...(target.latestSender ? [[term("agentContextView.notice.field.latestSender"), `@${target.latestSender}`] as [string, string]] : []),
        ...(target.preview !== null ? [[term("agentContextView.notice.field.preview"), target.preview] as [string, string]] : []),
        ...(target.mentioned ? [[term("agentContextView.notice.field.mentioned"), term("agentContextView.notice.yes")] as [string, string]] : []),
      ]);
      break;
    case "task":
      groups = notice.tasks.map((task) => [
        [term("agentContextView.notice.field.task"), `${task.ref} ${task.title}`],
        [term("agentContextView.notice.field.status"), task.status],
        ...(task.why ? [[term("agentContextView.notice.field.why"), task.why] as [string, string]] : []),
      ]);
      break;
    case "message":
      groups = [notice.fields.map((field) => [field.key, field.value])];
      break;
    default:
      groups = notice.label ? [[[term("agentContextView.notice.field.kind"), notice.label]]] : [];
  }
  return groups.filter((group) => group.length > 0).map((group, index) => (
    <DescriptionList key={index} direction="horizontal" data-testid="agent-context-view-notice-fields">
      {group.map(([key, value], item) => (
        <DescriptionItem key={item}>
          <DescriptionTerm>{key}</DescriptionTerm>
          <DescriptionDetails className="min-w-0 whitespace-pre-wrap wrap-break-word">{value}</DescriptionDetails>
        </DescriptionItem>
      ))}
    </DescriptionList>
  ));
}

/**
 * One thing a row shows. `values` are what Raft wrote on a line of its own
 * and the reader checked (a ref, a revision, a handle, a count, a time), one
 * string per value or group of values that reads as one; `quote` is text
 * someone else wrote, shown as a quote and as nothing else.
 */
type AttachedEntry = { values?: string[]; quote?: string };

/**
 * One row under a message's body: its term, written once, and its entries.
 * `frame`: the kind of frame it shows (the writer's table, RAFT_FRAME_KINDS),
 * `reply` for the `Reply:` sentence, `not-shown` for the count of frames the
 * reader dropped. Frames of one kind that follow each other (files, tasks,
 * reactions) are one row with an entry each.
 */
type AttachedRow = { frame: RaftFrameKind | "reply" | "not-shown"; term: string; entries: AttachedEntry[] };

/**
 * An entry's values as the texts of their boxes, which read `a · b · c` one
 * after another: the separator stays with the value before it, so no line
 * starts with one.
 */
function valueBoxes(values: readonly string[]): string[] {
  return values.map((value, index) => (index < values.length - 1 ? `${value} · ` : value));
}

/** A frame's time (`YYYY-MM-DDTHH:MM:SSZ`) as a message header writes one: the text the agent was given, in UTC. */
function frameTime(time: string): string {
  return time.replace("T", " ");
}

/**
 * What the frames under a message say (`attached`, a header with `frames=1`):
 * the sender's own description, its files, the tasks under it, the task
 * conversation it belongs to, a card's text, a generated view's marker, an edited task's current title
 * and description, a Worker's note, the reactions and an action card's
 * state. A message in the older writing carries the same in its body text,
 * so these stand right under the body and show as it does, open or closed,
 * in the order the writer prints the kinds. Two rows stand last whatever
 * frame they came from: `value` frames (a writer prints each right after the
 * frame whose slot failed; here they are together, as "Other") and the count
 * of frames not shown.
 *
 * DISPLAY ONLY (security review, #wg-ax:#93). Nothing here acts on
 * `attached`: no row is a link or a button, nothing runs a command (a card's
 * `View:` command is text), nothing is fetched by an attachment id or a task
 * ref, and nothing read here goes back into an agent's context. The reader
 * (readRaftAttached) already checked each handle, ref, emoji and count; they
 * are still shown as text, never made into a URL.
 *
 * Whose text a row shows is in its shape. A row's term is always the panel's
 * own word. Raft's values are the row's plain text (`values`); what someone
 * else wrote (a description, a file's name, a card's text and state, a
 * title, a note, a value) is a quote under it, behind the quote bar, and is
 * never a term, a heading or a control. A `View:` line that is not the
 * command a writer prints there is of no closed type, so it is a quote too.
 * Nobody is named who the frame did not name: a task edit with no `editor=`
 * shows no editor, a reaction shows its `reactors=` and a count of the rest.
 * `quoted` are a system message's quoted values (`[raft value of=msg key=title]`):
 * the row is labelled "Quoted value (key)", the key one of a closed set.
 * `values` frames are free text under a free key: the row is labelled "Other
 * (key)", so a key spelled like one of Raft's own labels is not taken for it.
 * `skipped` (frames the reader dropped) shows as a count alone, the last row:
 * neither their kinds nor their lines are shown as something Raft said. The
 * notice's original text, opened, still holds every line.
 */
function AttachedFrames({ attached }: { attached: RaftAttached }) {
  const { formatMessage } = useIntl();
  const term = (id: MessageId) => formatMessage({ id });
  const some = (...values: Array<string | null>) => values.filter((value) => value !== null);
  const { card, taskEdit, note, cardStatus } = attached;
  const reactionCount = attached.reactions.length + (attached.reactionsMore === null ? 0 : 1);
  const rows: AttachedRow[] = [
    ...(attached.about ? [{ frame: RAFT_FRAME_KINDS.about, term: term("agentContextView.notice.field.about"), entries: [{ quote: attached.about.description }] }] : []),
    ...(attached.attachments.length > 0 ? [{
      frame: RAFT_FRAME_KINDS.attachment,
      term: formatMessage({ id: "agentContextView.notice.field.attachment" }, { count: attached.attachments.length }),
      // A file's name is the uploader's text; the id is Raft's.
      entries: attached.attachments.map((attachment) => ({ values: [`id:${attachment.id}`], quote: attachment.filename })),
    }] : []),
    ...(attached.tasks.length > 0 ? [{
      frame: RAFT_FRAME_KINDS.task,
      // One task keeps the term every locale already has.
      term: term(attached.tasks.length === 1 ? "agentContextView.notice.field.task" : "agentContextView.notice.field.attachedTasks"),
      entries: attached.tasks.map((task) => ({ values: some(task.ref, task.status, task.assignee) })),
    }] : []),
    ...(attached.replyRef ? [{ frame: "reply" as const, term: term("agentContextView.notice.field.taskConversation"), entries: [{ values: [attached.replyRef] }] }] : []),
    ...(card ? [{
      frame: RAFT_FRAME_KINDS.card,
      term: term("agentContextView.notice.field.card"),
      entries: [{ values: card.revision === null ? [] : [formatMessage({ id: "agentContextView.notice.revision" }, { revision: card.revision })], quote: card.text }],
    }] : []),
    // A generated view's marker: Raft's own closed words, as the frame says them. The view's source is never in the context.
    ...(attached.ui ? [{
      frame: RAFT_FRAME_KINDS.ui,
      term: term("agentContextView.notice.field.ui"),
      entries: [{ values: some(`view:${attached.ui.view}`, attached.ui.shown === null ? null : `shown:${attached.ui.shown}`, attached.ui.own ? "own" : null) }],
    }] : []),
    ...(taskEdit ? [
      {
        frame: RAFT_FRAME_KINDS.taskEdit,
        term: term("agentContextView.notice.field.taskEdit"),
        entries: [{
          values: some(
            taskEdit.ref,
            taskEdit.revision === null ? null : formatMessage({ id: "agentContextView.notice.revision" }, { revision: taskEdit.revision }),
            // Only an editor the frame names; a frame that names none shows none.
            taskEdit.editor !== null
              ? formatMessage({ id: "agentContextView.notice.editedBy" }, { editor: taskEdit.editor })
              : taskEdit.bySystem ? term("agentContextView.notice.editedBySystem") : null,
            taskEdit.time === null ? null : frameTime(taskEdit.time),
          ),
        }],
      },
      ...(taskEdit.title === null ? [] : [{ frame: RAFT_FRAME_KINDS.title, term: term("agentContextView.notice.field.currentTitle"), entries: [{ quote: taskEdit.title }] }]),
      ...(taskEdit.description === null ? [] : [{ frame: RAFT_FRAME_KINDS.description, term: term("agentContextView.notice.field.currentDescription"), entries: [{ quote: taskEdit.description }] }]),
    ] : []),
    ...(note ? [{
      frame: RAFT_FRAME_KINDS.note,
      term: term("agentContextView.notice.field.workerNote"),
      entries: [{ values: some(note.worker, note.ended === null ? null : formatMessage({ id: "agentContextView.notice.ended" }, { time: frameTime(note.ended) })), quote: note.text }],
    }] : []),
    ...(reactionCount > 0 ? [{
      frame: RAFT_FRAME_KINDS.reaction,
      term: formatMessage({ id: "agentContextView.notice.field.reaction" }, { count: reactionCount }),
      entries: [
        ...attached.reactions.map((reaction) => ({
          values: some(
            // `?`: the writer could not print the emoji on its line; what it was is an "Other (emoji)" row.
            `${reaction.emoji ?? RAFT_HEADER_UNPRINTABLE} ${reaction.count}`,
            reaction.reactors.length === 0
              ? null
              : reaction.more === 0
                ? reaction.reactors.join(", ")
                : formatMessage({ id: "agentContextView.notice.reactorsAndMore" }, { reactors: reaction.reactors.join(", "), more: reaction.more }),
          ),
        })),
        ...(attached.reactionsMore === null ? [] : [{ values: [formatMessage({ id: "agentContextView.notice.reactionsMore" }, { count: attached.reactionsMore })] }]),
      ],
    }] : []),
    ...(cardStatus ? [
      { frame: RAFT_FRAME_KINDS.cardStatus, term: term("agentContextView.notice.field.cardState"), entries: [{ quote: cardStatus.state }] },
      ...(cardStatus.detail === "" ? [] : [{ frame: RAFT_FRAME_KINDS.cardStatus, term: term("agentContextView.notice.field.cardDetail"), entries: [{ quote: cardStatus.detail }] }]),
      // The command a writer prints is Raft's own; any other text under the label is of no closed type and is quoted.
      ...(cardStatus.view === null ? [] : [{ frame: RAFT_FRAME_KINDS.cardStatus, term: term("agentContextView.notice.field.cardView"), entries: [cardStatus.view.command ? { values: [cardStatus.view.text] } : { quote: cardStatus.view.text }] }]),
    ] : []),
    // A system message's quoted values (a task's title, a reason): the key is of the closed set the reader checked
    // (RAFT_SYSTEM_PART_KEYS), numbered as the sentence's placeholder is when it stands more than once; the text is a quote.
    ...attached.quoted.map((value) => ({ frame: RAFT_FRAME_KINDS.value, term: formatMessage({ id: "agentContextView.notice.field.quoted" }, { key: value.n === null ? value.key : `${value.key} ${value.n}` }), entries: [{ quote: value.text }] })),
    // A value's key is free text: it stands inside "Other (…)", so it never reads as one of the rows above.
    ...attached.values.map((value) => ({ frame: RAFT_FRAME_KINDS.value, term: formatMessage({ id: "agentContextView.notice.field.other" }, { key: value.key }), entries: [{ quote: value.text }] })),
    ...(attached.skipped.length > 0
      ? [{ frame: "not-shown" as const, term: term("agentContextView.notice.field.notShown"), entries: [{ values: [formatMessage({ id: "agentContextView.notice.attachedSkipped" }, { count: attached.skipped.length })] }] }]
      : []),
  ];
  if (rows.length === 0) return null;
  return (
    <div className="min-w-0 px-3 pb-2 ps-9" data-testid="agent-context-view-notice-attached">
      <DescriptionList direction="horizontal">
        {rows.map((row, item) => (
          <DescriptionItem key={item} data-frame={row.frame}>
            <DescriptionTerm>{row.term}</DescriptionTerm>
            <DescriptionDetails className="min-w-0 whitespace-pre-wrap wrap-break-word">
              {row.entries.map((entry, at) => (
                <Fragment key={at}>
                  {entry.values && entry.values.length > 0 ? (
                    <span className="w-full min-w-0" data-testid="agent-context-view-notice-attached-values">
                      {/* Each value is one box: a handle, a ref, an id or a time is not cut at a hyphen or a space; a value that does not fit moves to the next line whole, and only one longer than the line wraps. */}
                      {valueBoxes(entry.values).map((box, index) => <span key={index} className="inline-block max-w-full">{box}</span>)}
                    </span>
                  ) : null}
                  {entry.quote === undefined ? null : (
                    <Quote data-testid="agent-context-view-notice-attached-quote">{entry.quote}</Quote>
                  )}
                </Fragment>
              ))}
            </DescriptionDetails>
          </DescriptionItem>
        ))}
      </DescriptionList>
    </div>
  );
}

/** The one line a notice reads as, and what sits at its right (unread count, task status). */
function useSummary(notice: Notice): { summary: ReactNode; meta: string | null } {
  const { formatMessage } = useIntl();
  const { formatMessageTime } = useTimeFormatter();
  switch (notice.kind) {
    case "inbox": {
      const [only] = notice.targets;
      if (notice.targets.length === 1 && only) {
        return {
          summary: (
            <>
              <span className="font-semibold">{formatMessage({ id: "agentContextView.notice.inbox" }, { target: only.target })}</span>
              {only.latestSender ? <span className="ms-1.5 text-foreground-muted">{formatMessage({ id: "agentContextView.notice.newFrom" }, { sender: only.latestSender })}</span> : null}
            </>
          ),
          meta: only.pending === null ? null : formatMessage({ id: "agentContextView.notice.unread" }, { count: only.pending }),
        };
      }
      return {
        summary: <span className="font-semibold">{formatMessage({ id: "agentContextView.notice.inboxMany" }, { count: notice.targets.length })}</span>,
        meta: notice.pendingTotal === null ? null : formatMessage({ id: "agentContextView.notice.unread" }, { count: notice.pendingTotal }),
      };
    }
    case "task": {
      const [only] = notice.tasks;
      if (notice.tasks.length === 1 && only) {
        return { summary: <span className="font-semibold">{formatMessage({ id: "agentContextView.notice.task" }, { ref: only.ref, title: only.title })}</span>, meta: only.status };
      }
      return { summary: <span className="font-semibold">{formatMessage({ id: "agentContextView.notice.taskMany" }, { count: notice.count ?? notice.tasks.length })}</span>, meta: null };
    }
    case "message": {
      const target = notice.target ?? "";
      const time = headerTime(notice.time);
      return {
        summary: (
          <>
            <span className="font-semibold">
              {notice.externalSender
                // A bridged author has no Raft handle: its name and where it came from, as the message list shows it.
                ? formatMessage({ id: "agentContextView.notice.messageFromExternal" }, {
                  name: notice.externalSender.display_name,
                  source: formatExternalProviderLabel(notice.externalSender.source === "external" ? null : notice.externalSender.source, formatMessage)
                    ?? formatMessage({ id: "agentContextView.notice.externalSource" }),
                  target,
                })
                : notice.sender
                  ? formatMessage({ id: "agentContextView.notice.messageFrom" }, { sender: notice.sender, target })
                  : formatMessage({ id: "agentContextView.notice.messageIn" }, { target })}
            </span>
            {time ? <span className="ms-1.5 font-mono text-mono-meta text-foreground-hint">{formatMessageTime(time)}</span> : null}
          </>
        ),
        meta: null,
      };
    }
    default:
      return {
        summary: (
          <>
            <span className="font-semibold">{formatMessage({ id: "agentContextView.notice.generic" })}</span>
            {notice.label ? <span className="ms-1.5 text-foreground-muted">{notice.label}</span> : null}
          </>
        ),
        meta: null,
      };
  }
}

/**
 * One notice: its one line (a button that opens it), a message's body always
 * shown under it; opened, its parsed fields and its original text (mono,
 * with a copy button). Search reads the original text: its matches are
 * marked there, and a closed notice says how many it holds.
 */
const NoticeRow = memo(function NoticeRow({ notice, text, pieces, open, segment, onToggle, search }: {
  notice: Notice;
  /** The whole part's text, which `notice` is a range of. */
  text: string;
  /** The text cut at search's matches once for the whole delivery (null without a search). */
  pieces: readonly AgentContextViewTextPiece[] | null;
  open: boolean;
  segment: number;
  onToggle: (segment: number) => void;
  search: PartSearch | null;
}) {
  const { formatMessage } = useIntl();
  const bodyId = useId();
  const { summary, meta } = useSummary(notice);
  const shown = useMemo(() => (pieces ? sliceAgentContextViewPieces(pieces, notice.start, notice.end) : null), [notice.end, notice.start, pieces]);
  const matches = open || !shown ? 0 : shown.filter((piece) => piece.hit !== null).length;
  return (
    <div className="min-w-0" data-testid="agent-context-view-notice" data-kind={notice.kind}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        onClick={() => onToggle(segment)}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-callout outline-none hover:bg-fill-muted focus-visible:inset-ring-2 focus-visible:inset-ring-foreground"
        data-testid="agent-context-view-notice-toggle"
      >
        <span className="flex shrink-0 text-foreground-muted [&_svg]:size-4">{ICON[notice.kind]}</span>
        <span className="min-w-0 flex-1 truncate" data-testid="agent-context-view-notice-summary">{summary}</span>
        {matches > 0 ? (
          <span className="shrink-0 text-caption text-foreground" data-testid="agent-context-view-notice-matches">
            {formatMessage({ id: "agentContextView.search.partMatches" }, { count: matches })}
          </span>
        ) : null}
        {meta ? <span className="shrink-0 font-mono text-mono-meta text-foreground-hint" data-testid="agent-context-view-notice-meta">{meta}</span> : null}
        {open ? <ChevronUp aria-hidden className="size-4 shrink-0" /> : <ChevronDown aria-hidden className="size-4 shrink-0" />}
      </button>
      {notice.kind === "message" && notice.body ? (
        <p className="whitespace-pre-wrap wrap-break-word px-3 pb-2 ps-9 text-callout" data-testid="agent-context-view-notice-body">{notice.body}</p>
      ) : null}
      {/* Display only: see AttachedFrames. Nothing may act on `attached`. */}
      {notice.kind === "message" && notice.attached ? <AttachedFrames attached={notice.attached} /> : null}
      {open ? (
        <div id={bodyId} className="grid min-w-0 grid-cols-1 gap-2 px-3 pb-3 ps-9" data-testid="agent-context-view-notice-details">
          <Fields notice={notice} />
          <CodeBlock className="flex min-w-0 max-w-full flex-col">
            <CodeBlockHeader>
              <CodeBlockTitle>{formatMessage({ id: "agentContextView.notice.original" })}</CodeBlockTitle>
              <CodeBlockActions>
                <CopyOriginal text={text.slice(notice.start, notice.end)} />
              </CodeBlockActions>
            </CodeBlockHeader>
            <CodeBlockBody>
              <CodeBlockPre className="whitespace-pre-wrap wrap-break-word" data-testid="agent-context-view-notice-original">
                {shown ? <HighlightedPieces pieces={shown} search={search} /> : text.slice(notice.start, notice.end)}
              </CodeBlockPre>
            </CodeBlockBody>
          </CodeBlock>
        </div>
      ) : null}
    </div>
  );
});

/**
 * A user's text that Raft wrote (raftDeliveryParse in @botiverse/raft-shared), as a card:
 * several notices under "Raft delivered N notices" with their kinds' icons,
 * one alone without that line; the text between them (the envelope's "New
 * message received:") as muted lines, marked by search like the rest.
 */
export const AgentContextViewRaftDelivery = memo(function AgentContextViewRaftDelivery({ text, delivery, isOpen, onToggle, search }: {
  text: string;
  delivery: RaftDelivery;
  /** Whether the notice at a segment index is open (the list keeps it). */
  isOpen: (segment: number) => boolean;
  onToggle: (segment: number) => void;
  search: PartSearch | null;
}) {
  const { formatMessage } = useIntl();
  const pattern = search?.pattern ?? null;
  // Cut once per delivery and query; each notice and text line slices its range.
  const pieces = useMemo(() => (pattern ? splitAgentContextViewHits(text, pattern) : null), [pattern, text]);
  const kinds = useMemo(() => [...new Set(delivery.segments.flatMap((segment) => (segment.kind === "text" ? [] : [segment.kind])))], [delivery]);
  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-line-hairline" data-testid="agent-context-view-delivery">
      {delivery.notices > 1 ? (
        <div className="flex items-center gap-2 border-b border-line-hairline px-3 py-2" data-testid="agent-context-view-delivery-header">
          <span className="min-w-0 flex-1 truncate font-semibold">{formatMessage({ id: "agentContextView.notice.delivered" }, { count: delivery.notices })}</span>
          <span className="flex shrink-0 items-center gap-1.5 text-foreground-muted [&_svg]:size-4">
            {kinds.map((kind) => <Fragment key={kind}>{ICON[kind]}</Fragment>)}
          </span>
        </div>
      ) : null}
      <div className="rule-y rule-line-hairline">
        {delivery.segments.map((segment, index) => (segment.kind === "text"
          ? (
            <p key={index} className="whitespace-pre-wrap wrap-break-word px-3 py-2 text-caption text-foreground-muted" data-testid="agent-context-view-delivery-text">
              {pieces ? <HighlightedPieces pieces={sliceAgentContextViewPieces(pieces, segment.start, segment.end)} search={search} /> : text.slice(segment.start, segment.end)}
            </p>
          )
          : <NoticeRow key={index} notice={segment} text={text} pieces={pieces} open={isOpen(index)} segment={index} onToggle={onToggle} search={search} />))}
      </div>
    </div>
  );
});
