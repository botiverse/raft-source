import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ListRow,
  ListRowBody,
  ListRowBottom,
  ListRowDescription,
  ListRowGroup,
  ListRowIcon,
  ListRowTitle,
  ListRowTop,
  Status,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { WORKER_HUMAN_WAITING_AFTER_MS, WORKER_QUIET_AFTER_MS, workerLabelOrNull } from "@botiverse/raft-shared";
import type { WorkersReadRow } from "@botiverse/raft-shared";
import { Bot, TriangleAlert } from "lucide-react";
import Tooltip from "../ui/Tooltip";
import { formatTurnDuration } from "./AgentActivityOverview";
import { stopWorkerWithFeedback, workerRowFullObjects } from "./agentWorkers";
import type { AgentWorkersView } from "./agentWorkers";
import { agoText, formatWorkerSpan, workerObservedLine } from "./workerObservabilityText";

/**
 * Worker v1 (docs/contracts/worker-snapshot.md): the agent's Workers at the
 * top of its Workers panel. One raft-ui ListRow per Worker, one line of facts
 * as Sage worded them: `w1 · #eng:#7 · claude-opus-5-5 · 12m 0s · progress 4
 * minutes ago: …`, each part left out when it has none. Stop only for a viewer
 * with the agent's runtime control, after a size-sm Dialog with an orange
 * (warning) confirm (DS Feedback › Confirming). With the Computer offline or
 * the rows stale, Stop is disabled and its Tooltip says why; stale rows say
 * how old they are and never read as live. Its rule is not shown (Sage).
 * #40: its parent's label for it (`--name`) follows its id, muted:
 * `w3 · reviewer`; display only (the id stays what names it, Stop included).
 *
 * Worker observability (step 4, Kirby): a row with a launch id opens its
 * timeline (the whole row; Stop at its end stays its own target). A mark
 * starts the second line, words and an icon, never a Badge: "No activity for
 * 12m" (warning, its turn silent in the model), "In Bash for 12m" (a long
 * tool call, not a warning), "@alice waiting 3m" (`waitingFrom`; "Someone" without it), a warning from 2 minutes.
 *
 * What the daemon saw (PR 5, `machine:worker-observed-v1`): a live row from a
 * daemon that reports it has a third line in the words of `raft worker list`,
 * `Last output 24m ago (files) · last action 1m ago (Bash)` (no last action
 * while in a tool: the mark says so); its output part is a warning mark once
 * the Worker's no-output notice threshold passed in a running turn
 * (workerObservedLine). CPU and memory are in the Worker's detail. raft-ui's
 * ListRow names two lines; the third is one more ListRowBottom, composed from
 * its own parts.
 *
 * Rows the server's snapshot caps dropped (`omitted`, #38) are counted in the
 * heading and named after the rows in one muted line, "3 more not shown",
 * never as "no Workers".
 */
export function AgentWorkersGroup({
  agentId,
  parentHandle,
  view,
  canStop,
  computerOffline,
  onOpenTimeline,
}: {
  agentId: string;
  /** The agent's handle, without `@`: the conversation goes back to it. */
  parentHandle: string;
  view: AgentWorkersView;
  canStop: boolean;
  computerOffline: boolean;
  /** Worker observability: a row with a launch id opens its timeline. */
  onOpenTimeline?: (row: WorkersReadRow) => void;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  if (view.status === "loading") return null;
  if (view.status === "unknown") {
    return (
      <>
        <WorkersHeading count={0} />
        <Text.Sans size="caption" variant="note" className="block px-1 pb-1" data-testid="workers-unknown">
          {formatMessage({ id: "activity.workers.unknown" })}
        </Text.Sans>
      </>
    );
  }
  if (view.workers.length === 0 && view.omitted === 0 && !view.stale) return null;
  const staleAgo = view.receivedAtMs === null ? null : agoText(intl, view.nowMs - view.receivedAtMs);
  return (
    <>
      <WorkersHeading count={view.workers.length + view.omitted} live={!view.stale} />
      {view.stale && (
        <Text.Sans size="caption" variant="note" className="block px-1 pb-1" data-testid="workers-stale">
          {formatMessage({ id: "activity.workers.lastSeen" }, { ago: staleAgo ?? "" })}
        </Text.Sans>
      )}
      {view.workers.length > 0 && (
        <ListRowGroup>
          {view.workers.map((row) => (
            <WorkerRow
              key={row.worker}
              agentId={agentId}
              parentHandle={parentHandle}
              row={row}
              view={view}
              canStop={canStop}
              computerOffline={computerOffline}
              onOpenTimeline={onOpenTimeline}
            />
          ))}
        </ListRowGroup>
      )}
      {view.omitted > 0 && (
        <Text.Sans size="caption" variant="note" className="block px-1 pt-1 pb-1" data-testid="workers-omitted">
          {formatMessage({ id: "activity.workers.omitted" }, { count: view.omitted })}
        </Text.Sans>
      )}
    </>
  );
}

/** The Stop dialog's consequence (#22: a Worker may hold none, one or several conversations). */
function stopBody(intl: IntlShape, objects: readonly string[], parent: string): string {
  if (objects.length === 0) return intl.formatMessage({ id: "activity.workers.stop.bodyNone" }, { parent });
  if (objects.length === 1) return intl.formatMessage({ id: "activity.workers.stop.body" }, { object: objects[0], parent });
  return intl.formatMessage({ id: "activity.workers.stop.bodyMany" }, { objects: intl.formatList(objects, { type: "conjunction" }), parent });
}

/**
 * Stop for one Worker: the button, then the size-sm confirmation. Disabled,
 * its reason in a Tooltip, with the Computer offline or the rows stale. Used
 * by the panel's rows and by a Worker's timeline.
 */
export function WorkerStopControl({
  agentId,
  parentHandle,
  row,
  view,
  computerOffline,
  variant = "ghost",
}: {
  agentId: string;
  parentHandle: string;
  row: Pick<WorkersReadRow, "worker" | "object">;
  view: Pick<AgentWorkersView, "stale" | "markStopped">;
  computerOffline: boolean;
  variant?: "ghost" | "outline";
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const handleOpenChange = useCallback((open: boolean) => {
    if (!open && !busy) setConfirming(false);
  }, [busy]);
  const ask = useCallback(() => setConfirming(true), []);
  const confirm = useCallback(async () => {
    setBusy(true);
    try {
      const objects = workerRowFullObjects(row);
      await stopWorkerWithFeedback({ agentId, worker: row.worker, objects, objectList: intl.formatList(objects, { type: "conjunction" }), parentHandle, onStopped: view.markStopped }, formatMessage);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }, [agentId, formatMessage, intl, parentHandle, row, view.markStopped]);
  // Why Stop is unavailable, when it is (shown in its Tooltip).
  const blocked = computerOffline
    ? formatMessage({ id: "agent.detail.stopTurn.computerOffline" })
    : view.stale ? formatMessage({ id: "activity.workers.stop.staleReason" }) : null;
  const button = (
    <Button
      variant={variant}
      size="md"
      className="relative z-raised shrink-0"
      disabled={blocked !== null}
      focusableWhenDisabled
      aria-label={formatMessage({ id: "activity.workers.stopAria" }, { worker: row.worker })}
      onClick={ask}
      data-testid="worker-stop"
    >
      {formatMessage({ id: "activity.workers.stop" })}
    </Button>
  );
  return (
    <>
      {blocked ? <Tooltip content={blocked}>{button}</Tooltip> : button}
      <Dialog open={confirming} onOpenChange={handleOpenChange}>
        <DialogContent size="sm" data-testid="worker-stop-dialog">
          <DialogHeader>
            <DialogTitle>{formatMessage({ id: "activity.workers.stop.title" }, { worker: row.worker })}</DialogTitle>
            <DialogClose aria-label={formatMessage({ id: "common.confirm.closeDialog" })} />
          </DialogHeader>
          <DialogBody>
            <DialogDescription>{helperText(stopBody(intl, workerRowFullObjects(row), parentHandle), { why: "consequence", about: "worker" })}</DialogDescription>
          </DialogBody>
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" size="lg" disabled={busy} />}>{formatMessage({ id: "common.confirm.cancel" })}</DialogClose>
            <Button variant="warning" size="lg" loading={busy} onClick={confirm} data-testid="worker-stop-confirm">
              {formatMessage({ id: "activity.workers.stop" })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function WorkersHeading({ count, live = true }: { count: number; live?: boolean }) {
  const { formatMessage } = useIntl();
  return (
    <div className="flex items-center gap-2 px-1 pb-1.5 pt-3">
      <Status presence={live && count > 0 ? "busy" : "offline"} aria-hidden />
      <Text.Sans size="group">{formatMessage({ id: "activity.workers.title" })}</Text.Sans>
      <Text.Mono size="meta">{count}</Text.Mono>
    </div>
  );
}

/** A live row's mark (Kirby): its words, and whether it is a warning (then with its icon). Null: none. None on stale rows. */
function liveMark(intl: IntlShape, row: WorkersReadRow, nowMs: number, readAtMs: number): { text: string; warning: boolean } | null {
  const { formatMessage } = intl;
  const span = (ms: number) => formatWorkerSpan(formatMessage, ms);
  if (row.stalled) {
    const lastEventAt = row.lastEventAt ? Date.parse(row.lastEventAt) : Number.NaN;
    const silentMs = Math.max(WORKER_QUIET_AFTER_MS, Number.isNaN(lastEventAt) ? 0 : nowMs - lastEventAt);
    return { text: formatMessage({ id: "activity.workers.mark.stalled" }, { span: span(silentMs) }), warning: true };
  }
  const waitingAt = row.oldestWaitingAt ? Date.parse(row.oldestWaitingAt) : Number.NaN;
  const waitedMs = Number.isNaN(waitingAt) ? null : Math.max(0, nowMs - waitingAt);
  // Who sent the oldest waiting message: `waitingFrom` on the row from a newer server, else "Someone".
  const { waitingFrom } = row;
  const waiting = (ms: number) => waitingFrom
    ? formatMessage({ id: "activity.workers.mark.waiting" }, { person: waitingFrom, span: span(ms) })
    : formatMessage({ id: "activity.workers.mark.someoneWaiting" }, { span: span(ms) });
  if (waitedMs !== null && waitedMs >= WORKER_HUMAN_WAITING_AFTER_MS) return { text: waiting(waitedMs), warning: true };
  if (row.doing === "tool" && row.inToolForMs !== undefined) {
    const inToolMs = row.inToolForMs + Math.max(0, nowMs - readAtMs);
    return {
      text: row.tool ? formatMessage({ id: "activity.workers.mark.inTool" }, { tool: row.tool, span: span(inToolMs) }) : formatMessage({ id: "activity.workers.mark.inAnyTool" }, { span: span(inToolMs) }),
      warning: false,
    };
  }
  if (waitedMs !== null) return { text: waiting(waitedMs), warning: false };
  return null;
}

/** A mark at the start of a row's second line: a warning in warning ink with its icon, else in the line's own ink, set apart by weight. */
export function WorkerMark({ text, warning }: { text: string; warning: boolean }) {
  return warning ? (
    <span className="text-sm/5 font-semibold text-warning-strong" data-testid="worker-mark" data-tone="warning">
      <TriangleAlert aria-hidden className="me-1 inline size-3.5 align-[-2px]" />
      {text}
    </span>
  ) : (
    <Text.Sans size="small" render={<span />} className="font-semibold" data-testid="worker-mark" data-tone="default">{text}</Text.Sans>
  );
}

/**
 * A row whose title button covers it (opening the timeline) with Stop above:
 * raft-ui's ListRow has no trigger part beside a trailing action yet (Kirby
 * files it upstream), so the row draws an interactive ListRow's states for
 * its trigger: hover, press, and its own keyboard ring (not the button's).
 */
const ROW_TRIGGER_STATES = [
  "relative isolate",
  "has-[[data-row-trigger]:hover]:overlay-subtle",
  "has-[[data-row-trigger]:active]:overlay-medium",
  "has-[[data-row-trigger]:focus-visible]:keyboard:inset-ring-2",
  "has-[[data-row-trigger]:focus-visible]:keyboard:inset-ring-foreground",
].join(" ");

function WorkerRow({
  agentId,
  parentHandle,
  row,
  view,
  canStop,
  computerOffline,
  onOpenTimeline,
}: {
  agentId: string;
  parentHandle: string;
  row: WorkersReadRow;
  view: AgentWorkersView;
  canStop: boolean;
  computerOffline: boolean;
  onOpenTimeline?: (row: WorkersReadRow) => void;
}) {
  const intl = useIntl();
  const { formatMessage } = intl;
  const { nowMs } = view;
  const handleOpen = useCallback(() => onOpenTimeline?.(row), [onOpenTimeline, row]);
  const since = Date.parse(row.since);
  const progressAgeMs = row.progress ? Math.max(0, nowMs - Date.parse(row.progress.at)) : 0;
  const mark = view.stale ? null : liveMark(intl, row, nowMs, view.readAtMs);
  // Stale rows never read as live: no line of what the daemon saw.
  const observed = view.stale ? null : workerObservedLine(formatMessage, row, nowMs, view.readAtMs);
  // #22: every full conversation it holds (today's rows: their one; none: it holds no conversation), then where it may only post.
  const fullObjects = workerRowFullObjects(row);
  const postObjects = row.conversations?.flatMap((holding) => (holding.mode === "post" ? [holding.object] : [])) ?? [];
  const facts = [
    fullObjects.length > 0 ? intl.formatList(fullObjects, { type: "conjunction" }) : formatMessage({ id: "activity.workers.noConversation" }),
    postObjects.length > 0 ? formatMessage({ id: "activity.workers.postsIn" }, { objects: intl.formatList(postObjects, { type: "conjunction" }) }) : null,
    row.model ?? null,
    row.state === "starting" ? formatMessage({ id: "activity.workers.starting" }) : Number.isNaN(since) ? null : formatTurnDuration(formatMessage, nowMs - since),
    row.progress
      ? progressAgeMs < 60_000
        ? formatMessage({ id: "activity.workers.progressJustNow" }, { line: row.progress.text })
        : formatMessage({ id: "activity.workers.progress" }, { ago: agoText(intl, progressAgeMs), line: row.progress.text })
      : null,
  ].filter((part): part is string => Boolean(part)).join(" · ");
  const opens = Boolean(onOpenTimeline && row.launchId);
  // An odd or reserved value (one that reads as an id) is never shown.
  const label = workerLabelOrNull(row.label);
  // Joined here, like the summary line above, so no literal glue sits in JSX.
  const labelSuffix = label ? ["", label].join(" · ") : null;
  return (
    <ListRow interactive={false} className={opens ? ROW_TRIGGER_STATES : undefined} data-testid="worker-row" data-worker={row.worker}>
      <ListRowIcon><Bot /></ListRowIcon>
      <ListRowBody>
        <ListRowTop>
          {/* The whole row opens the timeline (its trigger covers the row); Stop sits above it. */}
          <ListRowTitle>
            {opens ? (
              <button
                type="button"
                data-row-trigger
                onClick={handleOpen}
                aria-label={formatMessage({ id: "activity.workers.timeline.openAria" }, { worker: row.worker })}
                className="text-left outline-none after:absolute after:inset-0"
                data-testid="worker-row-open"
              >
                {row.worker}
              </button>
            ) : row.worker}
            {labelSuffix ? <Text.Sans render={<span />} variant="note" data-testid="worker-row-label">{labelSuffix}</Text.Sans> : null}
          </ListRowTitle>
        </ListRowTop>
        <ListRowBottom>
          <ListRowDescription>
            {mark ? <><WorkerMark text={mark.text} warning={mark.warning} />{" · "}</> : null}
            {facts}
          </ListRowDescription>
        </ListRowBottom>
        {observed ? (
          <ListRowBottom>
            <ListRowDescription data-testid="worker-observed">
              {observed.output ? (observed.output.warning ? <WorkerMark text={observed.output.text} warning /> : observed.output.text) : null}
              {observed.action ? <>{observed.output ? " · " : null}{observed.action}</> : null}
            </ListRowDescription>
          </ListRowBottom>
        ) : null}
      </ListRowBody>
      {canStop ? <WorkerStopControl agentId={agentId} parentHandle={parentHandle} row={row} view={view} computerOffline={computerOffline} /> : null}
    </ListRow>
  );
}
