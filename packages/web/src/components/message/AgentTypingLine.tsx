import { memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import { lazyDeferred } from "../../boot/deferredUi";
import { selectTypingAgentIds, useAgentTyping, useAgentTypingStore } from "../../store/agentTypingStore";
import { useAgentStore } from "../../store/agentStore";
import { useAppearanceStore } from "../../store/appearanceStore";
import { WORKING_ID_SEPARATOR } from "../../features/channel/chatPanelHelpers";
import { useLiveAgentActivityStore } from "../../store/liveAgentActivityStore";
import type { LiveAgentActivityItem } from "../../utils/liveAgentActivity";
import { WorkingFaces, WorkingNowPopover } from "../layout/WorkingNowSummary";
import { useChannelWorkingAgents } from "./useChannelWorkingAgents";
import { useConversationWorkerLineAgentIds } from "./conversationWorkerState";
import { WorkerConversationLine } from "./WorkerConversationLine";
import type { WorkerLineAgent } from "./WorkerConversationLine";
import type { WorkerConversationTarget } from "./conversationWorkerState";
import { useConversationFailedTurns, useHasConversationFailedTurns, useResolvedFailedTurnRows } from "./conversationFailedTurnState";
import { failedTurnHintSeparator, formatFailedTurnNotice } from "./failedTurnCopy";
import type { ResolvedFailedTurnRow } from "./conversationFailedTurnState";
import { AGENT_STATUS_CHIPS_FLAG_KEY, useServerFeatureFlag } from "../../store/serverFeatureFlags";
import {
  chooseWorkingChipLevel,
  measureWorkingChipFit,
  STATUS_CHIP_LABEL_ATTR,
  STATUS_CHIP_LINE_CLASS,
  STATUS_CHIP_ROW_CLASS,
  WORKING_STATUS_CHIP_CLASS,
  WORKING_STATUS_CHIP_STATIC_CLASS,
} from "./agentStatusChipLayout";
import type { WorkingChipLevel } from "./agentStatusChipLayout";

const AgentFailedTurnSegment = lazyDeferred(() =>
  import("./AgentFailedTurnLine").then((mod) => ({ default: mod.AgentFailedTurnSegment })),
);
const AgentFailedTurnChip = lazyDeferred(() =>
  import("./AgentFailedTurnLine").then((mod) => ({ default: mod.AgentFailedTurnChip })),
);

/**
 * Agent typing line (raft-design 0042, stdrc #proj-chat:ce40cff2): who is
 * about to post here. Up to three still 19px faces and one muted sentence.
 * Nothing moves — no dots, no shimmer, no entrance.
 */

/** The line's ink (raft-design 0042): the typing line's, and the Worker line's in the same slot. */
const LINE_INK = "text-footnote text-foreground-muted";

const SENTENCE_IDS = {
  typing: {
    one: "message.agentTyping.typing.one",
    two: "message.agentTyping.typing.two",
    three: "message.agentTyping.typing.three",
    many: "message.agentTyping.typing.many",
  },
  replying: {
    one: "message.agentTyping.replying.one",
    two: "message.agentTyping.replying.two",
    three: "message.agentTyping.replying.three",
    many: "message.agentTyping.replying.many",
  },
} as const;

/** "Niko is typing…", "Niko and Kirby are typing…", "Niko, Kirby and Tenny are
 *  typing…", "Niko, Kirby and 3 other agents are typing…" (`replying`: the
 *  thread hint under a parent message). Empty for nobody. */
export function formatAgentTypingSentence(
  formatMessage: IntlShape["formatMessage"],
  kind: keyof typeof SENTENCE_IDS,
  names: readonly string[],
): string {
  const ids = SENTENCE_IDS[kind];
  const [first, second, third] = names;
  if (names.length === 0) return "";
  if (names.length === 1) return formatMessage({ id: ids.one }, { first });
  if (names.length === 2) return formatMessage({ id: ids.two }, { first, second });
  if (names.length === 3) return formatMessage({ id: ids.three }, { first, second, third });
  return formatMessage({ id: ids.many }, { first, second, others: names.length - 2, count: names.length });
}

interface TypingAgent {
  agentId: string;
  agentName: string;
  agentAvatarUrl: string | null;
}

/** The typing agents of one conversation, named from the agent store, or
 *  nothing while the Live agent activity setting is off. */
function useTypingAgents(channelId: string | null | undefined, parentMessageId: string | null): TypingAgent[] {
  const { formatMessage } = useIntl();
  const visible = useAppearanceStore((state) => state.showLiveAgentActivityBar);
  const agentIds = useAgentTyping(visible ? channelId : null, parentMessageId);
  const agents = useAgentStore((state) => state.agents);
  return useMemo(() => {
    if (agentIds.length === 0) return [];
    const fallback = formatMessage({ id: "activity.live.agentFallback" });
    return agentIds.map((agentId) => {
      const agent = agents.find((item) => item.id === agentId);
      return {
        agentId,
        agentName: agent?.displayName || agent?.name || fallback,
        agentAvatarUrl: agent?.avatarUrl ?? null,
      };
    });
  }, [agentIds, agents, formatMessage]);
}

/** Whether anyone is about to post into this conversation (false while the
 *  Live agent activity setting is off). Re-renders only when that flips. */
function useAgentTypingShown(channelId: string | null | undefined, parentMessageId: string | null): boolean {
  const visible = useAppearanceStore((state) => state.showLiveAgentActivityBar);
  return useAgentTypingStore((state) => (
    visible && selectTypingAgentIds(state, channelId, parentMessageId).length > 0
  ));
}

/**
 * For the list's bottom MessageListJumpControls (Back to bottom, the
 * unread-thread pill), which come after AgentTypingLine in the same
 * container: while the line shows, `--message-list-bottom-inset` is its
 * 24px row, so they sit 12px above it instead of 12px above the list's edge
 * and the two never overlap (raft-ui message-list.md, "Jump controls"). CSS
 * only (a sibling selector), so the panel does not re-render when typing
 * starts and stops. While select mode floats its toolbar over the list's
 * bottom, the list's container sets `--select-mode-reserve` (the toolbar's
 * room, SELECT_MODE_LIST_RESERVE_CLASS) and both sit that much higher.
 */
/** CSS variable written onto the list container by ResizeObserver so multi-line failed notices never cover the last message. */
const TYPING_LINE_HEIGHT_VAR = "--agent-typing-line-height";

/**
 * Flag agent_status_chips_v0 (#proj-mobile:#640): hints above the composer float and never move the
 * composer (artin, Lagoon). While any shows, the list's end grows by its height (scheme A, artin,
 * #proj-mobile:7ebe2479: AgentTypingListEnd), so the newest message can always be scrolled clear of
 * it; nothing while nothing shows. While the chip row shows the variable holds its 32px
 * (STATUS_CHIP_LINE_CLASS); a text line (a DM's or thread's typing, the Worker line) keeps its own
 * height. Back to bottom, select mode's inset and the end fade follow what shows.
 *
 * One hint at a time on the composer's edge: while the out-of-channel mention card floats on the
 * composer (the list's container carries COMPOSER_FLOAT_CARD_ATTR, composerFloatingCard.ts), the card
 * covers the line: the line is not drawn or heard (UNDER_FLOAT_CARD_CLASS), and the inset and the fade
 * drop it. Its list-end room stays, so the card coming or going never moves the list (Lagoon, mobile#6892).
 * The card is a pure float and takes no list-end room of its own.
 */
/** The line while the card covers it (`[data-composer-float-card] &`): not drawn, not in the accessibility tree, not hit. */
const UNDER_FLOAT_CARD_CLASS = "[[data-composer-float-card]_&]:invisible";
const STATUS_ROW_HEIGHT = "32px";

export const ABOVE_AGENT_TYPING_LINE_CLASS = [
  // `--composer-float-height`: while the out-of-channel mention card floats on the composer, how far it
  // reaches above the list's edge; the list's container gets it from the card (composerFloatingCard.ts),
  // so the controls clear the card. The card covers the line, so then the line adds nothing.
  "[--message-list-bottom-inset:calc(var(--select-mode-reserve,0px)+var(--composer-float-height,0px))]",
  "peer-data-[agent-typing=shown]/agent-typing:[--message-list-bottom-inset:calc(var(--select-mode-reserve,0px)+var(--agent-typing-line-height,--spacing(6)))]",
  "[[data-composer-float-card]_&]:peer-data-[agent-typing=shown]/agent-typing:[--message-list-bottom-inset:calc(var(--select-mode-reserve,0px)+var(--composer-float-height,0px))]",
].join(" ");

/**
 * For the list's end fade (raft-ui MessageListEndFade, rendered after
 * AgentTypingLine in the same container): while the line shows, the fade
 * grows by the line's actual height (24px for one line, taller when a failed
 * turn sentence wraps) and that band is solid panel colour, so the line gets
 * its own ground and the same fade runs above it. A message scrolled under
 * the line no longer shows through it. CSS only, like the jump controls above;
 * no motion, like the line itself.
 */
export const END_FADE_UNDER_AGENT_TYPING_LINE_CLASS = [
  "peer-data-[agent-typing=shown]/agent-typing:h-[calc(var(--spacing-timeline-section)-(--spacing(2))+var(--agent-typing-line-height,--spacing(6)))]",
  "peer-data-[agent-typing=shown]/agent-typing:[--tw-gradient-from-position:var(--agent-typing-line-height,--spacing(6))]",
  // The mention card covers the line: the fade is its own again (END_FADE_ABOVE_COMPOSER's).
  "[[data-composer-float-card]_&]:peer-data-[agent-typing=shown]/agent-typing:h-[calc(var(--spacing-timeline-section)-(--spacing(2)))]",
  "[[data-composer-float-card]_&]:peer-data-[agent-typing=shown]/agent-typing:[--tw-gradient-from-position:0px]",
].join(" ");

/**
 * The agent typing line (task #120): floats over the bottom of a
 * conversation's message list, directly above the composer, on the
 * composer's 20px edge. No reserved slot: nothing above the composer while
 * nobody types, and the composer never moves when the line comes and goes.
 * It has no fade of its own: the list's end fade (MessageListEndFade,
 * rendered just after it) grows under it while it shows, one step below it
 * (END_FADE_UNDER_AGENT_TYPING_LINE_CLASS).
 *
 * Render it inside the list's positioned container, next to the timeline.
 * In select mode it sits above the floating toolbar (`--select-mode-reserve`).
 * It stays mounted (the strip is `hidden` while nobody types): WebKit
 * restyles the whole timeline subtree when its parent's child list changes,
 * and the live region must already be in the page to be heard.
 *
 * In a channel (`workingAgentIdKey`, the channel's agents; not a DM, a
 * lounge or a thread) the line says who is working here, typing included
 * (stdrc: typing is one kind of working): the working agents' faces in the
 * order they started, then any typer not among them; "3 agents working here",
 * or the typing sentence and " · 2 others working". It is a button that opens
 * Working now for them, upward from the line. Only typing is announced.
 */
export const AgentTypingLine = memo(function AgentTypingLine({
  channelId,
  parentMessageId,
  workingAgentIdKey,
  workerConversation,
  workerAgents,
}: {
  channelId: string | null | undefined;
  /** The thread's root message in a thread panel; null for the channel itself. */
  parentMessageId: string | null;
  /** A channel's agent ids (WORKING_ID_SEPARATOR): the line also says who works here. Unset in a DM, a lounge, a thread. */
  workingAgentIdKey?: string;
  /** Worker v1: a thread's or task conversation's Worker line (in this slot while nobody types here). */
  workerConversation?: WorkerConversationTarget | null;
  /** The conversation's agents by id (the channel's members, another server's too), to name the Worker line's agents. */
  workerAgents?: ReadonlyMap<string, WorkerLineAgent>;
}) {
  const { formatMessage } = useIntl();
  const typing = useTypingAgents(channelId, parentMessageId);
  const working = useChannelWorkingAgents(workingAgentIdKey);
  const { notices: failedNotices, nowMs: failedNowMs } = useConversationFailedTurns(channelId, parentMessageId);
  const failedRows = useResolvedFailedTurnRows(failedNotices, workerAgents);
  const typingSentence = formatAgentTypingSentence(formatMessage, "typing", typing.map((agent) => agent.agentName));
  const inChannel = workingAgentIdKey !== undefined;
  const { faces, rows, typingIds } = useMemo(() => {
    const typingIds = new Set(typing.map((agent) => agent.agentId));
    const workingIds = new Set(working.map((item) => item.agentId));
    const extraTypers = typing.filter((agent) => !workingIds.has(agent.agentId));
    return {
      faces: [...working, ...extraTypers],
      rows: [...working, ...extraTypers.map(typerRow)],
      typingIds,
    };
  }, [typing, working]);
  const shownFaces = inChannel ? faces : typing;
  const others = working.filter((item) => !typingIds.has(item.agentId)).length;
  const sentence = !inChannel || (typing.length > 0 && others === 0)
    ? typingSentence
    : typing.length === 0
      ? formatMessage({ id: "message.agentTyping.workingHere" }, { count: faces.length })
      : formatMessage({ id: "message.agentTyping.typingAndOthers" }, { typing: typingSentence, others });
  const shown = shownFaces.length > 0;
  const failedShown = failedRows.length > 0;
  const failedAnnouncement = useMemo(() => {
    if (failedRows.length === 0) return "";
    if (failedRows.length === 1) {
      const row = failedRows[0]!;
      const formatted = formatFailedTurnNotice(formatMessage, row.notice, row.agentName, failedNowMs);
      return formatted.othersHint
        ? `${formatted.sentence}${failedTurnHintSeparator(formatted.sentence)}${formatted.othersHint}`
        : formatted.sentence;
    }
    return formatMessage({ id: "message.failedTurn.multipleTrigger" }, { count: failedRows.length });
  }, [failedNowMs, failedRows, formatMessage]);
  const statusAnnouncement = failedAnnouncement && typingSentence
    ? `${failedAnnouncement} · ${typingSentence}`
    : failedAnnouncement || typingSentence;
  // Worker v1: one line in this slot (Kirby): while anyone types or a failed-turn notice shows here,
  // they have the slot; the Worker line comes back once cleared.
  const workerLineShown = useWorkerLineShown(workerConversation, typingIds) && !shown && !failedShown;
  const anyLineShown = shown || failedShown;
  // #proj-mobile:#640 option C: a channel's working line and the failed-turn line as one row of chips.
  // A DM's or thread's typing alone stays the text line. Off: the text line, as before.
  const chipsOn = useServerFeatureFlag(AGENT_STATUS_CHIPS_FLAG_KEY).enabled;
  const chipRowShown = chipsOn && (failedShown || (shown && inChannel));
  const chipWorking = useMemo<StatusChipWorking | null>(() => {
    if (!chipRowShown || !shown) return null;
    if (!inChannel) return { faces: typing, full: sentence, short: sentence, count: typing.length, popover: null };
    return {
      faces,
      full: sentence,
      short: formatMessage({ id: "layout.workingNow.summary" }, { count: faces.length }),
      count: faces.length,
      popover: { items: rows, typingIds },
    };
  }, [chipRowShown, shown, inChannel, typing, faces, rows, typingIds, sentence, formatMessage]);
  const outerRef = useRef<HTMLDivElement | null>(null);
  const lineRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const host = outerRef.current?.parentElement;
    const line = lineRef.current;
    if (!host) return;
    if (chipRowShown) {
      // The chip row's fixed 32px while it shows; otherwise what shows sets it, as with the flag off.
      host.style.setProperty(TYPING_LINE_HEIGHT_VAR, STATUS_ROW_HEIGHT);
      return () => { host.style.removeProperty(TYPING_LINE_HEIGHT_VAR); };
    }
    if (!anyLineShown || !line) {
      host.style.removeProperty(TYPING_LINE_HEIGHT_VAR);
      return;
    }
    const syncHeight = () => {
      const measured = Math.ceil(line.getBoundingClientRect().height || line.offsetHeight);
      if (measured > 0) host.style.setProperty(TYPING_LINE_HEIGHT_VAR, `${measured}px`);
    };
    syncHeight();
    if (typeof ResizeObserver === "undefined") {
      return () => { host.style.removeProperty(TYPING_LINE_HEIGHT_VAR); };
    }
    const observer = new ResizeObserver(syncHeight);
    observer.observe(line);
    return () => {
      observer.disconnect();
      host.style.removeProperty(TYPING_LINE_HEIGHT_VAR);
    };
  }, [anyLineShown, failedRows, sentence, chipRowShown]);
  return (
    <div
      ref={outerRef}
      data-agent-typing={anyLineShown || workerLineShown ? "shown" : undefined}
      className={`peer/agent-typing pointer-events-none absolute inset-x-0 bottom-[var(--select-mode-reserve,0px)] z-float ${UNDER_FLOAT_CARD_CLASS}`}
    >
      <span role="status" data-testid="agent-typing-status" className="sr-only">{statusAnnouncement}</span>
      {/* Always mounted (it reads and listens); it draws nothing while someone types or failed here. */}
      <WorkerConversationLine target={workerConversation} typingAgentIds={typingIds} agentById={workerAgents} inkClassName={LINE_INK} hidden={anyLineShown} />
      <div ref={lineRef} data-testid="agent-typing-line" className={chipRowShown ? STATUS_CHIP_LINE_CLASS : failedShown ? "relative min-h-6" : "relative h-6"} hidden={!anyLineShown}>
        {chipRowShown ? (
          <StatusChipRow failedRows={failedRows} failedNowMs={failedNowMs} working={chipWorking} />
        ) : failedShown ? (
          <div className="flex min-h-6 min-w-0 flex-wrap items-start gap-x-1.5 gap-y-0.5 px-5 py-0.5">
            <Suspense fallback={null}>
              <AgentFailedTurnSegment rows={failedRows} nowMs={failedNowMs} mutedInkClassName={LINE_INK} />
            </Suspense>
            {shown && inChannel ? (
              <>
                <span aria-hidden="true" className={`${LINE_INK} shrink-0`}>·</span>
                <WorkingNowPopover
                  items={rows}
                  typingAgentIds={typingIds}
                  label={sentence}
                  side="top"
                  align="start"
                  testId="agent-typing-trigger"
                  className={`group pointer-events-auto -mx-1 inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-control px-1 text-left ${LINE_INK} outline-none focus-visible:shadow-focus open-popup:bg-fill-medium`}
                >
                  <span className="min-w-0 truncate decoration-[1.5px] underline-offset-[3px] group-hover:underline">{sentence}</span>
                </WorkingNowPopover>
              </>
            ) : shown ? (
              <>
                <span aria-hidden="true" className={`${LINE_INK} shrink-0`}>·</span>
                <span aria-hidden="true" className={`min-w-0 truncate ${LINE_INK}`}>{sentence}</span>
              </>
            ) : null}
          </div>
        ) : shown && inChannel ? (
          <div className="absolute inset-x-5 bottom-0 flex h-6 min-w-0 items-center">
            <WorkingNowPopover
              items={rows}
              typingAgentIds={typingIds}
              label={sentence}
              side="top"
              align="start"
              testId="agent-typing-trigger"
              className={`group pointer-events-auto -mx-1 flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-control px-1 text-left ${LINE_INK} outline-none focus-visible:shadow-focus open-popup:bg-fill-medium`}
            >
              <WorkingFaces items={faces} still testId="agent-typing-faces" />
              <span className="min-w-0 truncate decoration-[1.5px] underline-offset-[3px] group-hover:underline">{sentence}</span>
            </WorkingNowPopover>
          </div>
        ) : shown ? (
          <div
            aria-hidden="true"
            className={`absolute inset-x-5 bottom-0 flex h-6 min-w-0 items-center gap-1.5 ${LINE_INK}`}
          >
            <WorkingFaces items={typing} still testId="agent-typing-faces" />
            <span className="min-w-0 truncate">{sentence}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
});

interface StatusChipWorking {
  faces: readonly Pick<LiveAgentActivityItem, "agentId" | "agentAvatarUrl">[];
  /** The line's sentence ("3 agents working here", "Niko is typing…"): alone, and always the chip's name. */
  full: string;
  /** Beside a failed chip: the summary ("3 agents working"); a DM's typing keeps its sentence. */
  short: string;
  count: number;
  /** A channel: the chip opens Working now. A DM or a thread: not a button, as its typing line is not. */
  popover: { items: readonly LiveAgentActivityItem[]; typingIds: ReadonlySet<string> } | null;
}

/** The working chip's label; the chip is its parent (the Working now trigger takes no extra attributes). */
const WORKING_LABEL_ATTRS = { [STATUS_CHIP_LABEL_ATTR]: "working" } as const;
const MEASURE_CLASS = "invisible absolute start-0 top-0 whitespace-nowrap text-footnote";

/**
 * The status row as chips (flag agent_status_chips_v0, agentStatusChipLayout.ts): the failed-turn
 * chip, then the working chip, on one row that never wraps. The working chip steps down by room
 * (chooseWorkingChipLevel), measured from hidden copies of its labels whenever the row, the failed
 * chip or the copy changes.
 */
function StatusChipRow({
  failedRows,
  failedNowMs,
  working,
}: {
  failedRows: readonly ResolvedFailedTurnRow[];
  failedNowMs: number;
  working: StatusChipWorking | null;
}) {
  const withFailure = failedRows.length > 0;
  const [level, setLevel] = useState<WorkingChipLevel>(withFailure ? "short" : "full");
  const rowRef = useRef<HTMLDivElement | null>(null);
  const failedSlotRef = useRef<HTMLSpanElement | null>(null);
  const fullRef = useRef<HTMLSpanElement | null>(null);
  const shortRef = useRef<HTMLSpanElement | null>(null);
  const countRef = useRef<HTMLSpanElement | null>(null);
  const hasWorking = working !== null;
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row || !hasWorking) return;
    const measure = () => {
      const fit = measureWorkingChipFit(row, { full: fullRef.current, short: shortRef.current, count: countRef.current }, withFailure);
      if (fit) setLevel(chooseWorkingChipLevel(fit));
    };
    measure();
    // The web font widens the copy when it arrives; a level chosen with the fallback font would stay cut.
    let live = true;
    void document.fonts?.ready.then(() => { if (live) measure(); });
    if (typeof ResizeObserver === "undefined") return () => { live = false; };
    // The row's width, and the failed chip's (it loads after the row and changes with its copy).
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    if (failedSlotRef.current) observer.observe(failedSlotRef.current);
    return () => { live = false; observer.disconnect(); };
  }, [hasWorking, withFailure, working?.full, working?.short, working?.count]);
  const label = working ? (level === "full" ? working.full : level === "short" ? working.short : String(working.count)) : "";
  const workingContent = working ? (
    <>
      <span className="flex shrink-0">
        <WorkingFaces items={working.faces} still testId="agent-typing-faces" />
      </span>
      <span {...WORKING_LABEL_ATTRS} className={level === "count" ? "shrink-0 font-semibold tabular-nums" : "min-w-0 truncate"}>{label}</span>
    </>
  ) : null;
  const workingFit = level === "count" ? "shrink-0" : "";
  return (
    <div ref={rowRef} data-testid="agent-status-chips" data-working-level={working ? level : undefined} className={STATUS_CHIP_ROW_CLASS}>
      {withFailure ? (
        <span ref={failedSlotRef} className="flex min-w-0">
          <Suspense fallback={null}>
            <AgentFailedTurnChip rows={failedRows} nowMs={failedNowMs} mutedInkClassName={LINE_INK} />
          </Suspense>
        </span>
      ) : null}
      {working?.popover ? (
        <WorkingNowPopover
          items={working.popover.items}
          typingAgentIds={working.popover.typingIds}
          label={working.full}
          side="top"
          align="start"
          testId="agent-typing-trigger"
          className={`${WORKING_STATUS_CHIP_CLASS} ${LINE_INK} ${workingFit}`}
        >
          {workingContent}
        </WorkingNowPopover>
      ) : working ? (
        <span aria-hidden="true" className={`${WORKING_STATUS_CHIP_STATIC_CLASS} ${LINE_INK} ${workingFit}`}>
          {workingContent}
        </span>
      ) : null}
      {working ? (
        // Clipped, so a long sentence measured at its natural width never widens the page.
        <span aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
          <span ref={fullRef} aria-hidden="true" className={MEASURE_CLASS}>{working.full}</span>
          <span ref={shortRef} aria-hidden="true" className={MEASURE_CLASS}>{working.short}</span>
          <span ref={countRef} aria-hidden="true" className={`${MEASURE_CLASS} font-semibold tabular-nums`}>{working.count}</span>
        </span>
      ) : null}
    </div>
  );
}

/** Working now's row for an agent about to post that the live-activity feed
 *  has not reported working (its row reads "Typing…" all the same). */
function typerRow(agent: TypingAgent): LiveAgentActivityItem {
  return {
    id: `typing-${agent.agentId}`, kind: "message", agentId: agent.agentId, agentName: agent.agentName,
    agentAvatarUrl: agent.agentAvatarUrl, text: "", context: null, activity: null,
    createdAt: 0, startedAt: 0, idleSince: null,
  };
}

/**
 * The list's extra end while the status line floats above the composer, on top of the list's own end
 * (a section step above the composer): the last message can always be scrolled whole above the line,
 * with room between them (scheme A, artin, #proj-mobile:7ebe2479; raft-design working-agents.md,
 * "Hints above the composer"): the line's height (`--agent-typing-line-height`, measured by
 * AgentTypingLine; the chip row's 32px) and 6px. The out-of-channel mention card takes no room (a pure
 * float, artin 689f3625). While it floats it covers the line, but the line's room stays: the card
 * coming or going doesn't move the list (the App does the same, mobile#6892).
 * Goes in the timeline footer; MessageTimeline observes it: a reader who follows the bottom stays
 * pinned to it when it grows or shrinks (one move, in the same frame), and the rows of one scrolled
 * up stay where they are (the room is below them). Nothing while nothing shows: in a channel
 * (`workingAgentIdKey`), while nobody types or works here.
 */
const AGENT_TYPING_LIST_END_CLASS = "min-h-7.5 h-[calc(var(--agent-typing-line-height,24px)+6px)]";

export const AgentTypingListEnd = memo(function AgentTypingListEnd({
  channelId,
  parentMessageId,
  workingAgentIdKey,
  workerConversation,
}: {
  channelId: string | null | undefined;
  parentMessageId: string | null;
  workingAgentIdKey?: string;
  /** Worker v1: the conversation's Worker lines take room too. */
  workerConversation?: WorkerConversationTarget | null;
}) {
  const typing = useAgentTypingShown(channelId, parentMessageId);
  const working = useAnyChannelAgentWorking(workingAgentIdKey);
  const visible = useAppearanceStore((state) => state.showLiveAgentActivityBar);
  const typingIds = useAgentTyping(visible ? channelId : null, parentMessageId);
  const typingIdSet = useMemo(() => new Set(typingIds), [typingIds]);
  const workerLine = useWorkerLineShown(workerConversation, typingIdSet);
  const failedTurns = useHasConversationFailedTurns(channelId, parentMessageId);
  // One line in the slot, whichever it is (the chip row with agent_status_chips_v0 on); tracks a
  // wrapped failed-turn line's height via --agent-typing-line-height.
  const lineShown = typing || working || workerLine || failedTurns;
  return lineShown ? <div aria-hidden="true" data-testid="agent-typing-list-end" className={AGENT_TYPING_LIST_END_CLASS} /> : null;
});

/** Whether the conversation's Worker line shows: an agent with a Worker state there that is not typing there. */
function useWorkerLineShown(target: WorkerConversationTarget | null | undefined, typingIds: ReadonlySet<string>): boolean {
  const agentIds = useConversationWorkerLineAgentIds(target);
  return agentIds !== "" && agentIds.split(",").some((agentId) => !typingIds.has(agentId));
}

/** Whether any of a channel's agents is at work (false while the setting is
 *  off). Re-renders only when that flips. */
function useAnyChannelAgentWorking(agentIdKey: string | undefined): boolean {
  const visible = useAppearanceStore((state) => state.showLiveAgentActivityBar);
  const ids = useMemo(() => new Set(agentIdKey ? agentIdKey.split(WORKING_ID_SEPARATOR) : []), [agentIdKey]);
  return useLiveAgentActivityStore((state) => visible && state.items.some((item) => ids.has(item.agentId)));
}

/**
 * Under a parent message in the channel: "Niko is replying" while an agent is
 * about to post into its thread (even one with no replies yet). Takes no space
 * when nobody is.
 */
export const AgentReplyingHint = memo(function AgentReplyingHint({
  channelId,
  parentMessageId,
}: {
  channelId: string;
  parentMessageId: string;
}) {
  const { formatMessage } = useIntl();
  const typing = useTypingAgents(channelId, parentMessageId);
  if (typing.length === 0) return null;
  return (
    <div
      role="status"
      data-testid="agent-replying-hint"
      className="mt-1 flex min-w-0 items-center gap-1.5 text-footnote text-foreground-muted"
    >
      <WorkingFaces items={typing} still testId="agent-replying-faces" />
      <span className="min-w-0 truncate">
        {formatAgentTypingSentence(formatMessage, "replying", typing.map((agent) => agent.agentName))}
      </span>
    </div>
  );
});
