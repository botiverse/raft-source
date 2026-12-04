import type { IntlShape } from "react-intl";
import { WORKER_HUMAN_WAITING_AFTER_MS, WORKER_QUIET_AFTER_MS } from "@botiverse/raft-shared";
import type { WorkerEventEndReason } from "@botiverse/raft-shared";
import type { HeldConversationWorkerState } from "../message/conversationWorkerState";

/**
 * Worker observability (step 4): how the web words a Worker's times, end
 * reasons and the conversation's line. The words themselves are catalog
 * entries (en.ts, the `workerObs.*`, `activity.workers.*` and
 * `conversation.worker.*` block), so the text review changes them there.
 */

type FormatMessage = IntlShape["formatMessage"];

/** "12m", "2h 5m", "3d 4h": a Worker's span, in whole minutes (at least 1). */
export function formatWorkerSpan(formatMessage: FormatMessage, ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return formatMessage({ id: "workerObs.span.minutes" }, { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return formatMessage({ id: "workerObs.span.hours" }, { hours, minutes: minutes % 60 });
  return formatMessage({ id: "workerObs.span.days" }, { days: Math.floor(hours / 24), hours: hours % 24 });
}

/**
 * Why a Worker ended, in the ended record's words (Sage): `finished`,
 * `paused, waiting on @x`, `stopped by @x`, `expired`, … `stoppedBy` and
 * `waitingOn` (handles without `@`) when the read carries them.
 */
export function formatWorkerEndReason(
  formatMessage: FormatMessage,
  reason: WorkerEventEndReason,
  parentHandle: string,
  who: { stoppedBy?: string | null; waitingOn?: string | null } = {},
): string {
  switch (reason) {
    case "done": return formatMessage({ id: "activity.workers.reason.done" });
    case "expired": return formatMessage({ id: "activity.workers.reason.expired" });
    case "stopped_by_person":
    case "stopped_by": return who.stoppedBy
      ? formatMessage({ id: "activity.workers.reason.stoppedBy" }, { person: who.stoppedBy })
      : formatMessage({ id: "activity.workers.reason.stoppedByPerson" });
    case "stopped": return formatMessage({ id: "activity.workers.reason.stopped" }, { parent: parentHandle });
    case "waiting_on": return who.waitingOn
      ? formatMessage({ id: "activity.workers.reason.waitingOn" }, { person: who.waitingOn })
      : formatMessage({ id: "activity.workers.reason.waitingOnSomeone" });
    case "parent_restarted": return formatMessage({ id: "activity.workers.reason.parentRestarted" }, { parent: parentHandle });
    case "daemon_shutdown": return formatMessage({ id: "activity.workers.reason.daemonShutdown" });
    case "start_failed": return formatMessage({ id: "activity.workers.reason.startFailed" });
    case "exited":
    case "turn_failed": return formatMessage({ id: "activity.workers.reason.error" });
  }
}

/** The parts of one line: `who` may be cut short when the line is too long; `tail` (time, who waits, the warning) never is. */
export interface WorkerLineParts {
  who: string;
  tail: string;
  /** `warning`: the tail (`scope: "tail"`) or the whole line (`"all"`, a hand-back still waiting) in warning ink with its icon. */
  tone: "default" | "warning";
  scope: "tail" | "all";
  /** For the combined line: how urgent its warning is (higher first; 0 none), and how long the Worker has held the conversation. */
  urgency: number;
  heldMs: number;
}

/**
 * One agent's line in a conversation (Sage, DECISIONS 2026-11-25), or null for none:
 *
 * - working: `Worker w3 of @Sage is handling this · 12m`, then ` · running Bash` when the state names the tool
 *   (not in a joint channel or privacy mode, which send none, and not with Live agent activity off: `reduced`);
 * - a person waiting: `… is handling this · @alice waiting 3m` (`someone` without a name), a warning from 2 minutes;
 * - handed back: `@alice's message went back to @Sage · waiting 3m` (`A message …` without a name), all of it a warning;
 * - stalled in the model: `Worker w3 of @Sage · no activity for 12m` (warning); without a Worker name only when the
 *   state says since when (`quietSinceAt`), else the working line;
 * - in one tool 10 minutes or more: `Worker w3 of @Sage · in Bash for 12m` (not a warning); without a tool name, the
 *   working line;
 * - an agent that can't be named (`agentHandle` null): `A Worker is handling this · 12m` (with `· someone waiting
 *   3m` when a person waits); stalled `A Worker · no activity for 12m` (warning); handed back `A message went back to
 *   its agent · waiting 3m` (warning); in a tool, the working line.
 *
 * Without `quietSinceAt` (an older server) a stall counts from 10 minutes
 * before this tab first saw it, a tool call from when this tab first saw it.
 */
export function formatConversationWorkerLine(
  formatMessage: FormatMessage,
  held: HeldConversationWorkerState,
  agentHandle: string | null,
  nowMs: number,
  reduced = false,
): WorkerLineParts | null {
  const { state } = held;
  const agent = agentHandle ?? "";
  // An agent that can't be named (not in this conversation's member list): "A Worker …" (Sage), never a made-up
  // handle. Its stall keeps the warning ("A Worker · no activity for 12m"), a long tool call shows as working, and a
  // hand-back is "A message went back to its agent".
  const unnamed = agentHandle === null;
  const age = (iso: string | undefined) => {
    const at = iso ? Date.parse(iso) : Number.NaN;
    return Number.isNaN(at) ? 0 : Math.max(0, nowMs - at);
  };
  const span = (ms: number) => formatWorkerSpan(formatMessage, ms);
  const heldMs = age(state.sinceAt);
  const handling = unnamed
    ? formatMessage({ id: "conversation.worker.handlingUnknown" })
    : state.worker
      ? formatMessage({ id: "conversation.worker.handling" }, { worker: state.worker, agent })
      : formatMessage({ id: "conversation.worker.handlingAnonymous" }, { agent });
  const who = unnamed
    ? formatMessage({ id: "conversation.worker.whoUnknown" })
    : state.worker
      ? formatMessage({ id: "conversation.worker.who" }, { worker: state.worker, agent })
      : formatMessage({ id: "conversation.worker.whoAnonymous" }, { agent });
  const waitingMs = age(state.waitingSinceAt ?? state.sinceAt);
  const quietMs = state.quietSinceAt ? age(state.quietSinceAt) : null;
  const working = (): WorkerLineParts => {
    const tool = !reduced && state.doing === "tool" && state.tool ? state.tool : null;
    const tail = tool ? `${span(heldMs)} · ${formatMessage({ id: "conversation.worker.running" }, { tool })}` : span(heldMs);
    return { who: handling, tail, tone: "default", scope: "tail", urgency: 0, heldMs };
  };
  switch (state.state) {
    case "none":
      return null;
    case "handed_back":
      return {
        who: unnamed
          ? formatMessage({ id: "conversation.worker.handedBackUnknown" })
          : state.waitingFrom
          ? formatMessage({ id: "conversation.worker.handedBack" }, { person: state.waitingFrom, agent })
          : formatMessage({ id: "conversation.worker.handedBackSomeone" }, { agent }),
        tail: formatMessage({ id: "conversation.worker.waitingFor" }, { span: span(waitingMs) }),
        tone: "warning",
        scope: "all",
        urgency: 2_000_000_000 + waitingMs,
        heldMs,
      };
    case "waiting": {
      const warn = waitingMs >= WORKER_HUMAN_WAITING_AFTER_MS;
      return {
        who: handling,
        tail: state.waitingFrom
          ? formatMessage({ id: "conversation.worker.waiting" }, { person: state.waitingFrom, span: span(waitingMs) })
          : formatMessage({ id: "conversation.worker.someoneWaiting" }, { span: span(waitingMs) }),
        tone: warn ? "warning" : "default",
        scope: "tail",
        urgency: warn ? 2_000_000_000 + waitingMs : 0,
        heldMs,
      };
    }
    case "stalled": {
      // Since when it went silent, from the state, or the Worker's own name to put on a counted guess; else working.
      if (!state.worker && quietMs === null) return working();
      const silentMs = quietMs ?? WORKER_QUIET_AFTER_MS + Math.max(0, nowMs - held.stateSeenAtMs);
      return { who, tail: formatMessage({ id: "conversation.worker.noActivity" }, { span: span(silentMs) }), tone: "warning", scope: "tail", urgency: 1_000_000_000 + silentMs, heldMs };
    }
    case "handling": {
      const inToolMs = quietMs ?? nowMs - held.doingSeenAtMs;
      if (!unnamed && !reduced && state.doing === "tool" && state.tool && inToolMs >= WORKER_QUIET_AFTER_MS) {
        return { who, tail: formatMessage({ id: "conversation.worker.inTool" }, { tool: state.tool, span: span(inToolMs) }), tone: "default", scope: "tail", urgency: 0, heldMs };
      }
      return working();
    }
  }
}

/**
 * Several agents' Workers in one conversation: one line (Kirby),
 * `2 Workers are handling this · 12m` (the longest held), or with a warning
 * the most urgent one's tail in place of the time.
 */
export function combineWorkerLines(formatMessage: FormatMessage, lines: readonly WorkerLineParts[]): WorkerLineParts {
  const urgent = lines.reduce<WorkerLineParts | null>((best, line) => (line.urgency > (best?.urgency ?? 0) ? line : best), null);
  const heldMs = Math.max(...lines.map((line) => line.heldMs));
  return {
    who: formatMessage({ id: "conversation.worker.combined" }, { count: lines.length }),
    tail: urgent ? urgent.tail : formatWorkerSpan(formatMessage, heldMs),
    tone: urgent ? "warning" : "default",
    scope: "tail",
    urgency: urgent?.urgency ?? 0,
    heldMs,
  };
}

/**
 * "4 minutes ago", "2 hours ago", "3 days ago": the relative formatter, in the
 * largest whole unit (at least 1 minute; a progress line under a minute old
 * says "just now" itself).
 */
export function agoText(intl: IntlShape, ageMs: number): string {
  const minutes = Math.max(1, Math.round(ageMs / 60_000));
  if (minutes < 60) return intl.formatRelativeTime(-minutes, "minute", { numeric: "always" });
  const hours = Math.round(minutes / 60);
  if (hours < 48) return intl.formatRelativeTime(-hours, "hour", { numeric: "always" });
  return intl.formatRelativeTime(-Math.round(hours / 24), "day", { numeric: "always" });
}
