import { Fragment, useCallback, useMemo } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import { ArrowLeft, Bot, TriangleAlert } from "lucide-react";
import {
  Badge,
  Button,
  DescriptionDetails,
  DescriptionItem,
  DescriptionList,
  DescriptionTerm,
  ListRow,
  ListRowBody,
  ListRowBottom,
  ListRowChevron,
  ListRowDescription,
  ListRowGroup,
  ListRowIcon,
  ListRowMeta,
  ListRowTitle,
  ListRowTop,
  ScrollArea,
  Status,
  Text,
  TextLink,
  Timeline,
  TimelineContent,
  TimelineItem,
  TimelineTime,
  TimelineTitle,
} from "@botiverse/raft-ui";
import type { TimelineItemVariant } from "@botiverse/raft-ui";
import type { WorkerEventData, WorkerEventEndReason, WorkerTimelineResponse, WorkersReadRow } from "@botiverse/raft-shared";
import api from "../../api/client";
import { useOpenMessage } from "../../hooks/useOpenMessage";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import type { MessageId } from "../../i18n/messages";
import type { Message } from "../../store/messageStore";
import { formatRowTime } from "../../utils/timeFormatting";
import type { RowTimeCopy } from "../../utils/timeFormatting";
import EmptyState from "../ui/EmptyState";
import { showToast } from "../toastBridge";
import { formatTurnDuration } from "./AgentActivityOverview";
import { useWorkerTimeline } from "./agentWorkers";
import type { AgentWorkersView, OpenWorkerTimeline, RecentWorker } from "./agentWorkers";
import { WorkerStopControl } from "./AgentWorkerRows";
import { formatWorkerComputer, formatWorkerEndReason, formatWorkerSpan, workerObservedLine, workerProcessText } from "./workerObservabilityText";

/**
 * Worker observability (step 4; Kirby's layout, Sage's words, 2026-11-25):
 * the Workers panel's "Recently ended" group (the agent's Worker launches of
 * the last 7 days that ended) and one launch's timeline, pushed one level
 * into the panel as a runtime sub-agent's detail is: a header (Worker and
 * conversation, its state, Stop while it runs), its facts, then its events in
 * order on a raft-ui Timeline, one item per turn, messages as "View message"
 * links.
 */

/** "Recently ended": one row per launch that ended, newest first; nothing while none did (or before the first read). */
export function RecentWorkersGroup({ workers, parentHandle, onOpen }: { workers: readonly RecentWorker[] | null; parentHandle: string; onOpen: (open: OpenWorkerTimeline) => void }) {
  const { formatMessage } = useIntl();
  // One row per launch (the read's rows are per launch; a repeat would make two rows with one key).
  const ended = [...new Map((workers ?? []).filter((row) => Boolean(row.endedAt && row.launchId)).map((row) => [row.launchId, row] as const)).values()];
  if (ended.length === 0) return null;
  return (
    <>
      <div className="flex items-center gap-2 px-1 pb-1.5 pt-3">
        <Status presence="offline" aria-hidden />
        <Text.Sans size="group">{formatMessage({ id: "activity.workers.recent.title" })}</Text.Sans>
        <Text.Mono size="meta">{ended.length}</Text.Mono>
      </div>
      <ListRowGroup data-testid="workers-recent">
        {ended.map((row) => <RecentWorkerRow key={row.launchId} row={row} parentHandle={parentHandle} onOpen={onOpen} />)}
      </ListRowGroup>
      <Text.Sans size="caption" variant="note" className="block px-1 pt-1.5">{formatMessage({ id: "activity.workers.recent.note" })}</Text.Sans>
    </>
  );
}

function useRowTimeCopy(): RowTimeCopy {
  const { formatMessage } = useIntl();
  return useMemo(() => ({
    now: formatMessage({ id: "activity.list.time.now" }),
    minutes: (count) => formatMessage({ id: "activity.list.time.minutes" }, { count }),
    hours: (count) => formatMessage({ id: "activity.list.time.hours" }, { count }),
    yesterdayAt: (time) => formatMessage({ id: "activity.list.time.yesterdayAt" }, { time }),
    dayAt: (day, time) => formatMessage({ id: "activity.list.time.dayAt" }, { day, time }),
  }), [formatMessage]);
}

function RecentWorkerRow({ row, parentHandle, onOpen }: { row: RecentWorker; parentHandle: string; onOpen: (open: OpenWorkerTimeline) => void }) {
  const { formatMessage } = useIntl();
  const { options } = useTimeFormatter();
  const copy = useRowTimeCopy();
  const open = useCallback(() => onOpen({ launchId: row.launchId, worker: row.worker, object: row.object }), [onOpen, row]);
  const startedAt = Date.parse(row.startedAt);
  const endedAt = row.endedAt ? Date.parse(row.endedAt) : Number.NaN;
  const time = row.endedAt ? formatRowTime(row.endedAt, { ...options, copy }) : null;
  const facts = [
    row.object,
    row.reason ? formatWorkerEndReason(formatMessage, row.reason, parentHandle, row) : null,
    Number.isNaN(startedAt) || Number.isNaN(endedAt) ? null : formatMessage({ id: "activity.workers.recent.ran" }, { span: formatWorkerSpan(formatMessage, endedAt - startedAt) }),
    row.handedBack ? formatMessage({ id: "activity.workers.recent.handedBack" }, { count: row.handedBack }) : null,
  ].filter((part): part is string => Boolean(part)).join(" · ");
  return (
    <ListRow onClick={open} data-testid="worker-recent-row" data-launch-id={row.launchId}>
      <ListRowIcon><Bot /></ListRowIcon>
      <ListRowBody>
        <ListRowTop>
          <ListRowTitle>{row.worker}</ListRowTitle>
          {time ? <ListRowMeta title={time.words}>{time.older ? time.words : time.shown}</ListRowMeta> : null}
        </ListRowTop>
        <ListRowBottom>
          <ListRowDescription>{facts}</ListRowDescription>
        </ListRowBottom>
      </ListRowBody>
      <ListRowChevron />
    </ListRow>
  );
}

/** A message the timeline names: "View message"; a click finds where it is read (the viewer's own permissions) and opens it there. */
function ViewMessageLink({ messageId }: { messageId: string }) {
  const { formatMessage } = useIntl();
  const openMessage = useOpenMessage();
  const open = useCallback(() => {
    const unavailable = () => showToast({ title: formatMessage({ id: "messageLink.unavailable.title" }), type: "error" });
    void api.get(`/messages/context/${encodeURIComponent(messageId)}`, { params: { before: 0, after: 0 } })
      .then(({ data }) => {
        const payload = data as { messages?: Message[]; targetMessageId?: string };
        const target = (payload.messages ?? []).find((message) => message.id === (payload.targetMessageId ?? messageId));
        if (target) void openMessage(target.channelId, target.id);
        else unavailable();
      })
      .catch(unavailable);
  }, [formatMessage, messageId, openMessage]);
  return (
    <TextLink onClick={open} data-testid="worker-timeline-message" data-message-id={messageId}>
      {formatMessage({ id: "activity.workers.timeline.viewMessage" })}
    </TextLink>
  );
}

type TimelineEvent = WorkerTimelineResponse["events"][number];

interface EventItem {
  key: number;
  kind: TimelineEvent["kind"];
  at: string;
  variant: TimelineItemVariant;
  warning: boolean;
  title: string;
  detail: ReactNode[];
}

/** Parts joined with " · ", each keyed by its place (a detail line is rendered as an array). */
const join = (parts: ReactNode[]): ReactNode[] => parts.map((part, index) => <Fragment key={index}>{index === 0 ? null : " · "}{part}</Fragment>);

function endedWithError(reason: WorkerEventEndReason): boolean {
  return reason === "exited" || reason === "start_failed" || reason === "turn_failed";
}

/**
 * A report's title (not progress, not needs_parent): a kind this page does
 * not know (a newer daemon's, on a tab loaded before the deploy) gets the
 * neutral "Reported to @parent", never another kind's title (#31, Tenny).
 */
function reportTitleId(kind: string): MessageId {
  switch (kind) {
    case "needs_decision": return "activity.workers.event.needsDecision";
    case "out_of_scope": return "activity.workers.event.outOfScope";
    case "delivered": return "activity.workers.event.delivered";
    case "heads_up": return "activity.workers.event.headsUp";
    default: return "activity.workers.event.reported";
  }
}

/**
 * The events as the timeline shows them: a turn's start folds into its end
 * (one item per turn; a turn still running shows its start); a report that
 * is only the Worker's word to its parent (`needs_parent`) is left out
 * (Sage), and the text of any report but progress is never shown.
 */
function eventItems(intl: IntlShape, events: readonly TimelineEvent[], parentHandle: string, worker: string): EventItem[] {
  const { formatMessage } = intl;
  const span = (ms: number) => formatWorkerSpan(formatMessage, ms);
  const between = (from: string, to: string) => Math.max(0, Date.parse(to) - Date.parse(from)) || 0;
  const endedTurns = new Set(events.flatMap((event) => (event.kind === "turn_ended" ? [(event.data as WorkerEventData<"turn_ended">).turn] : [])));
  const view = (messageId: string) => <ViewMessageLink key={messageId} messageId={messageId} />;
  const items: EventItem[] = [];
  const push = (event: TimelineEvent, item: Omit<EventItem, "key" | "kind" | "at" | "warning"> & { warning?: boolean }) => {
    items.push({ key: event.seq, kind: event.kind, at: event.occurredAt, warning: false, ...item });
  };
  for (const event of events) {
    switch (event.kind) {
      case "handed_out": {
        const data = event.data as WorkerEventData<"handed_out">;
        push(event, { variant: "default", title: formatMessage({ id: "activity.workers.event.handedOut" }, { parent: parentHandle }), detail: join([...(data.object ? [data.object] : []), ...(data.model ? [data.model] : [])]) });
        break;
      }
      case "delegated": {
        // #22: another conversation handed over (or one it may only post in), named by the server only to its readers.
        const data = event.data as WorkerEventData<"delegated">;
        push(event, { variant: "default", title: formatMessage({ id: data.mode === "full" ? "activity.workers.event.delegated" : "activity.workers.event.delegatedPostOnly" }, { parent: parentHandle }), detail: join([data.object]) });
        break;
      }
      case "undelegated": {
        const data = event.data as WorkerEventData<"undelegated">;
        push(event, { variant: "default", title: formatMessage({ id: "activity.workers.event.undelegated" }, { parent: parentHandle }), detail: join([data.object]) });
        break;
      }
      case "delivered": {
        const data = event.data as WorkerEventData<"delivered">;
        const via: MessageId = data.via === "new_turn" ? "activity.workers.event.via.newTurn" : data.via === "steered" ? "activity.workers.event.via.steered" : "activity.workers.event.via.queued";
        const title: MessageId = data.sender === "human" ? "activity.workers.event.delivered.human" : data.sender === "agent" ? "activity.workers.event.delivered.agent" : "activity.workers.event.delivered.system";
        push(event, { variant: "default", title: formatMessage({ id: title }), detail: join([formatMessage({ id: via }), view(data.messageId)]) });
        break;
      }
      case "turn_started": {
        const data = event.data as WorkerEventData<"turn_started">;
        if (!endedTurns.has(data.turn)) push(event, { variant: "information", title: formatMessage({ id: "activity.workers.event.turnRunning" }, { turn: data.turn }), detail: [] });
        break;
      }
      case "turn_ended": {
        const data = event.data as WorkerEventData<"turn_ended">;
        const detail: ReactNode[] = [formatMessage({ id: "activity.workers.event.turnSent" }, { count: data.sent.length })];
        if (data.tokens) detail.push(formatMessage({ id: "activity.workers.event.turnTokens" }, { tokens: intl.formatNumber(data.tokens.input + data.tokens.output, { notation: "compact", maximumFractionDigits: 1 }) }));
        if (data.outcome !== "completed") detail.push(formatMessage({ id: data.outcome === "failed" ? "activity.workers.event.turnFailed" : "activity.workers.event.turnInterrupted" }));
        push(event, {
          variant: data.outcome === "completed" ? "success" : "warning",
          title: formatMessage({ id: "activity.workers.event.turn" }, { turn: data.turn, span: formatTurnDuration(formatMessage, data.durationMs), toolCalls: data.toolCalls }),
          detail: join(detail),
        });
        break;
      }
      case "reported": {
        const data = event.data as WorkerEventData<"reported">;
        if (data.reportKind === "needs_parent") break;
        const title = data.reportKind === "progress"
          ? data.text ? formatMessage({ id: "activity.workers.event.progress" }, { text: data.text }) : formatMessage({ id: "activity.workers.event.progressReported" })
          : formatMessage({ id: reportTitleId(data.reportKind) }, { parent: parentHandle });
        push(event, { variant: "default", title, detail: [] });
        break;
      }
      case "quiet": {
        const data = event.data as WorkerEventData<"quiet">;
        const where = data.doing === "model"
          ? formatMessage({ id: "activity.workers.event.quiet.model" })
          : data.tool ? formatMessage({ id: "activity.workers.event.quiet.tool" }, { tool: data.tool }) : formatMessage({ id: "activity.workers.event.quiet.anyTool" });
        // Silent in the model is the stall; in a tool, a long call (Tenny): not a warning.
        const warning = data.doing === "model";
        push(event, { variant: warning ? "warning" : "default", warning, title: formatMessage({ id: "activity.workers.event.quiet" }, { span: span(between(data.quietSinceAt, event.occurredAt)) }), detail: join([where]) });
        break;
      }
      case "active": {
        const data = event.data as WorkerEventData<"active">;
        push(event, { variant: "default", title: formatMessage({ id: "activity.workers.event.active" }, { span: span(between(data.quietSinceAt, event.occurredAt)) }), detail: [] });
        break;
      }
      case "human_waiting": {
        const data = event.data as WorkerEventData<"human_waiting">;
        push(event, { variant: "warning", warning: true, title: formatMessage({ id: "activity.workers.event.humanWaiting" }, { span: span(between(data.sinceAt, event.occurredAt)) }), detail: join([view(data.messageId)]) });
        break;
      }
      case "no_output": {
        // The no-output notice went to the parent (what the daemon saw): one warning item, with the open call's tool.
        const data = event.data as WorkerEventData<"no_output">;
        push(event, {
          variant: "warning",
          warning: true,
          title: formatMessage({ id: "activity.workers.event.noOutput" }, { span: span(between(data.sinceAt, event.occurredAt)) }),
          detail: join([
            ...(data.tool ? [formatMessage({ id: "activity.workers.event.quiet.tool" }, { tool: data.tool })] : []),
            formatMessage({ id: "activity.workers.event.noOutput.told" }, { parent: parentHandle }),
          ]),
        });
        break;
      }
      case "handed_to_parent": {
        const data = event.data as WorkerEventData<"handed_to_parent">;
        const title = data.reason === "overdue"
          ? formatMessage({ id: "activity.workers.event.handedToParent" }, { parent: parentHandle, span: span(data.waitedMs) })
          : formatMessage({ id: "activity.workers.event.handedToParentEnded" }, { parent: parentHandle });
        push(event, { variant: "default", title, detail: join([view(data.messageId)]) });
        break;
      }
      case "human_settled": {
        const data = event.data as WorkerEventData<"human_settled">;
        const values = { who: data.by === "worker" ? worker : `@${parentHandle}`, span: span(data.waitedMs), parent: parentHandle };
        const id: MessageId = data.how === "replied" ? "activity.workers.event.settled.replied"
          : data.how === "reacted" ? "activity.workers.event.settled.reacted"
            : data.how === "deleted" ? "activity.workers.event.settled.deleted"
              : data.how === "agent_left" ? "activity.workers.event.settled.agentLeft"
                : "activity.workers.event.settled.expired";
        const unanswered = data.how === "expired_24h";
        push(event, { variant: unanswered ? "warning" : "success", warning: unanswered, title: formatMessage({ id }, values), detail: join([view(data.messageId)]) });
        break;
      }
      case "ended": {
        const data = event.data as WorkerEventData<"ended">;
        const who = { stoppedBy: data.stoppedBy, waitingOn: data.waitingOn };
        const title = data.reason === "done"
          ? formatMessage({ id: "activity.workers.event.ended.done" }, { span: span(data.durationMs) })
          : data.reason === "waiting_on"
            ? data.waitingOn
              ? formatMessage({ id: "activity.workers.event.ended.waitingOn" }, { person: data.waitingOn, span: span(data.durationMs) })
              : formatMessage({ id: "activity.workers.event.ended.waitingOnSomeone" }, { span: span(data.durationMs) })
            : formatMessage({ id: "activity.workers.event.ended" }, { reason: formatWorkerEndReason(formatMessage, data.reason, parentHandle, who), span: span(data.durationMs) });
        const detail: ReactNode[] = [data.note ?? formatMessage({ id: "activity.workers.event.ended.noNote" })];
        if (data.handedBack > 0) detail.push(formatMessage({ id: "activity.workers.recent.handedBack" }, { count: data.handedBack }));
        push(event, { variant: data.reason === "done" ? "success" : endedWithError(data.reason) ? "warning" : "default", title, detail: join(detail) });
        break;
      }
    }
  }
  return items;
}

type WorkerState = "working" | "finished" | "stopped" | "error" | "ended";

const STATE_CHIP: Record<WorkerState, { badge: "busy" | "success" | "muted" | "warning"; light: { presence: "busy" | "offline" | "error" } | { variant: "success" }; labelId: MessageId }> = {
  working: { badge: "busy", light: { presence: "busy" }, labelId: "activity.workers.state.working" },
  finished: { badge: "success", light: { variant: "success" }, labelId: "activity.workers.state.finished" },
  stopped: { badge: "muted", light: { presence: "offline" }, labelId: "activity.workers.state.stopped" },
  error: { badge: "warning", light: { presence: "error" }, labelId: "activity.workers.state.error" },
  // Its live row went, its end (and why) not read yet.
  ended: { badge: "muted", light: { presence: "offline" }, labelId: "activity.workers.state.ended" },
};

function stateOf(reason: WorkerEventEndReason | null | undefined): WorkerState {
  if (!reason) return "ended";
  if (reason === "done") return "finished";
  return endedWithError(reason) ? "error" : "stopped";
}

/** One launch's timeline, pushed into the panel; Back returns to the list. */
export function WorkerTimelineDetail({
  agentId,
  open,
  parentHandle,
  live,
  ended,
  refreshKey,
  view,
  canStop,
  computerOffline,
  onBack,
}: {
  agentId: string;
  open: OpenWorkerTimeline;
  parentHandle: string;
  /** Its live row, while it runs (its model, Stop). */
  live: WorkersReadRow | null;
  /** Its recent row, once it ended. */
  ended: RecentWorker | null;
  /** Changes when its live row moves on, goes, or its end is known: the timeline is read again. */
  refreshKey?: string;
  view: AgentWorkersView;
  canStop: boolean;
  computerOffline: boolean;
  onBack: () => void;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const { formatClockWithSeconds } = useTimeFormatter();
  const clock = useCallback((value: string) => formatClockWithSeconds(value).toUpperCase(), [formatClockWithSeconds]);
  const timeline = useWorkerTimeline(agentId, open.launchId, refreshKey);
  const events = useMemo(() => (timeline.status === "loaded" ? timeline.events : []), [timeline]);
  const items = useMemo(() => eventItems(intl, events, parentHandle, open.worker), [events, intl, open.worker, parentHandle]);
  const endEvent = events.find((event) => event.kind === "ended");
  const endData = endEvent ? (endEvent.data as WorkerEventData<"ended">) : null;
  const reason = ended?.reason ?? endData?.reason ?? null;
  const chip = STATE_CHIP[live ? "working" : stateOf(reason)];
  const handedOut = events.find((event) => event.kind === "handed_out");
  const model = live?.model ?? (handedOut ? (handedOut.data as WorkerEventData<"handed_out">).model : null) ?? null;
  const startedAt = ended?.startedAt ?? live?.since ?? handedOut?.occurredAt ?? null;
  const endedAt = ended?.endedAt ?? endEvent?.occurredAt ?? null;
  const turns = events.filter((event) => event.kind === "turn_started").length;
  // #22: a Worker that holds no conversation is named alone.
  const title = open.object ? `${open.worker} · ${open.object}` : open.worker;
  const heldMs = startedAt ? Math.max(0, (endedAt ? Date.parse(endedAt) : view.nowMs) - Date.parse(startedAt)) : null;
  const who = ended ?? { stoppedBy: endData?.stoppedBy, waitingOn: endData?.waitingOn };
  // What the daemon saw (PR 5, Kirby): its output as its row words it, with what counts as output; its process (CPU, memory) beside its Computer.
  const observedOutput = live && !view.stale ? workerObservedLine(formatMessage, live, view.nowMs, view.readAtMs)?.output ?? null : null;
  const processText = live ? workerProcessText(formatMessage, live) : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="worker-timeline">
      <div className="flex items-start gap-2 border-b border-line-seam px-(--surface-inset) py-3 max-md:px-4">
        <Button variant="ghost" size="icon-md" aria-label={formatMessage({ id: "activity.subagents.back" })} onClick={onBack} data-testid="worker-timeline-back"><ArrowLeft /></Button>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <h3 className="m-0"><Text.Sans size="large" render={<span />} className="line-clamp-2 font-mono font-semibold">{title}</Text.Sans></h3>
          <div>
            <Badge appearance="soft" variant={chip.badge} data-testid="worker-timeline-state">
              <Status {...chip.light} aria-hidden />
              {formatMessage({ id: chip.labelId })}
            </Badge>
          </div>
        </div>
        {live && canStop ? <WorkerStopControl agentId={agentId} parentHandle={parentHandle} row={live} view={view} computerOffline={computerOffline} variant="outline" /> : null}
      </div>
      <ScrollArea role="region" aria-label={title} className="flex-1">
        {timeline.status === "unavailable" ? (
          <EmptyState className="py-10" icon={<Bot size={36} />} title={formatMessage({ id: "activity.workers.timeline.unavailable" })} />
        ) : (
          <>
            <DescriptionList direction="horizontal" className="border-b border-line-seam px-(--surface-inset) py-3 max-md:px-4">
              {open.object ? <DescriptionItem><DescriptionTerm>{formatMessage({ id: "activity.workers.detail.conversation" })}</DescriptionTerm><DescriptionDetails>{open.object}</DescriptionDetails></DescriptionItem> : null}
              {model ? <DescriptionItem><DescriptionTerm>{formatMessage({ id: "activity.workers.detail.model" })}</DescriptionTerm><DescriptionDetails>{model}</DescriptionDetails></DescriptionItem> : null}
              {startedAt ? <DescriptionItem><DescriptionTerm>{formatMessage({ id: "activity.workers.detail.started" })}</DescriptionTerm><DescriptionDetails>{clock(startedAt)}</DescriptionDetails></DescriptionItem> : null}
              {heldMs !== null ? (
                <DescriptionItem>
                  <DescriptionTerm>{formatMessage({ id: "activity.workers.detail.time" })}</DescriptionTerm>
                  <DescriptionDetails>{[formatWorkerSpan(formatMessage, heldMs), ...(turns > 0 ? [formatMessage({ id: "activity.workers.detail.turns" }, { count: turns })] : [])].join(" · ")}</DescriptionDetails>
                </DescriptionItem>
              ) : null}
              {observedOutput ? (
                <DescriptionItem>
                  <DescriptionTerm>{formatMessage({ id: "activity.workers.detail.output" })}</DescriptionTerm>
                  <DescriptionDetails data-testid="worker-timeline-output">
                    <span className="block">{observedOutput.text}</span>
                    <Text.Sans size="caption" variant="note" className="block" data-testid="worker-timeline-output-note">{formatMessage({ id: "activity.workers.detail.outputNote" })}</Text.Sans>
                  </DescriptionDetails>
                </DescriptionItem>
              ) : null}
              {live && view.computer ? <DescriptionItem><DescriptionTerm>{formatMessage({ id: "activity.workers.detail.computer" })}</DescriptionTerm><DescriptionDetails data-testid="worker-timeline-computer">{formatWorkerComputer(formatMessage, view.computer)}</DescriptionDetails></DescriptionItem> : null}
              {processText ? <DescriptionItem><DescriptionTerm>{formatMessage({ id: "activity.workers.detail.process" })}</DescriptionTerm><DescriptionDetails data-testid="worker-timeline-process">{processText}</DescriptionDetails></DescriptionItem> : null}
              {reason ? <DescriptionItem><DescriptionTerm>{formatMessage({ id: "activity.workers.detail.ended" })}</DescriptionTerm><DescriptionDetails>{formatWorkerEndReason(formatMessage, reason, parentHandle, who)}</DescriptionDetails></DescriptionItem> : null}
            </DescriptionList>
            {timeline.status === "loading" ? (
              <Text.Sans size="caption" variant="note" className="block px-(--surface-inset) py-3 max-md:px-4" data-testid="worker-timeline-status">
                {formatMessage({ id: "activity.workers.timeline.loading" })}
              </Text.Sans>
            ) : (
              <div className="px-(--surface-inset) py-3 max-md:px-4">
                <Timeline size="sm" data-testid="worker-timeline-events">
                  {items.map((item) => (
                    <TimelineItem key={item.key} variant={item.variant} data-testid="worker-timeline-event" data-kind={item.kind}>
                      <TimelineTitle>
                        {item.warning
                          ? <span className="text-warning-strong"><TriangleAlert aria-hidden className="me-1 inline size-3.5 align-[-2px]" />{item.title}</span>
                          : item.title}
                      </TimelineTitle>
                      <TimelineTime>{clock(item.at)}</TimelineTime>
                      {item.detail.length > 0 ? <TimelineContent>{item.detail}</TimelineContent> : null}
                    </TimelineItem>
                  ))}
                </Timeline>
                <Text.Sans size="caption" variant="note" className="block pt-3">{formatMessage({ id: "activity.workers.timeline.footer" })}</Text.Sans>
              </div>
            )}
          </>
        )}
      </ScrollArea>
    </div>
  );
}
