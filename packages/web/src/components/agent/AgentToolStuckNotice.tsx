import { Button } from "@botiverse/raft-ui";
import { currentTimeMs } from "@botiverse/raft-shared";
import type { ToolStuckActivityDiagnostic } from "@botiverse/raft-shared";
import { useSyncExternalStore } from "react";
import { useIntl } from "react-intl";
import Tooltip from "../ui/Tooltip";
import { subscribeLiveTime } from "../../hooks/liveTimeClock";
import type { AgentDisplayState } from "../../store/agentStore";

const MINUTE_MS = 60_000;

/**
 * Whole minutes the agent has been quiet on the tool call. `quietSinceMs` is
 * the agent's Computer clock, so a small skew against the browser is expected;
 * it is shown in minutes and never below the reported threshold.
 */
export function toolStuckMinutes(toolStuck: ToolStuckActivityDiagnostic, nowMs: number): number {
  const quietMs = Math.max(nowMs - toolStuck.quietSinceMs, toolStuck.thresholdMs);
  return Math.max(1, Math.floor(quietMs / MINUTE_MS));
}

/**
 * The stuck report to show, if any. A blocked or offline agent's status says
 * that instead, even if a stuck snapshot is still stored.
 */
export function visibleToolStuck(
  toolStuck: ToolStuckActivityDiagnostic | undefined,
  displayState: Pick<AgentDisplayState, "isOnline" | "blocked">,
): ToolStuckActivityDiagnostic | undefined {
  return toolStuck && displayState.isOnline && !displayState.blocked ? toolStuck : undefined;
}

const subscribeNever = () => () => {};

/**
 * The "stuck on <tool> · X min · N waiting" line, re-rendered when its minutes
 * change while the agent is stuck (no clock otherwise). Null when not stuck.
 */
export function useToolStuckText(toolStuck: ToolStuckActivityDiagnostic | undefined): string | null {
  const { formatMessage } = useIntl();
  // The minutes are the live clock's value, not read while rendering; a tick re-reads them.
  const readMinutes = () => (toolStuck ? toolStuckMinutes(toolStuck, currentTimeMs()) : 0);
  const minutes = useSyncExternalStore(toolStuck ? subscribeLiveTime : subscribeNever, readMinutes, readMinutes);
  if (!toolStuck) return null;
  return formatMessage(
    { id: "agent.status.toolStuck" },
    { tool: toolStuck.toolName, minutes, queued: toolStuck.queuedMessages },
  );
}

/**
 * Task #25 / #triage #36: the agent is stuck on one tool call — no output for
 * the daemon's threshold — so new messages queue behind it. Says so instead of
 * a plain "busy", with how long and how much is waiting, and (for whoever can
 * control the agent) the way out: stop just this turn; the agent stays.
 * This status line is the only place it shows: the owner gets no DM or
 * notification about a stuck tool call.
 *
 * One line: the text gives up the width first (it ends in "…", the full
 * sentence in its tooltip); Stop, the status's action, is the chip-height
 * outline Button right after it and never shrinks or wraps.
 */
export function AgentToolStuckNotice({
  toolStuck,
  onStop,
}: {
  toolStuck: ToolStuckActivityDiagnostic;
  /** Stops the current turn. Absent when the viewer can't control this agent. */
  onStop?: () => void;
}) {
  const { formatMessage } = useIntl();
  const text = useToolStuckText(toolStuck);
  return (
    <div className="flex min-w-0 items-center gap-2" data-testid="agent-tool-stuck">
      {/* The full line first (a long tool name is cut here), then what it means. */}
      <Tooltip content={<><div>{text}</div><div>{formatMessage({ id: "agent.status.toolStuckHint" })}</div></>}>
        <span className="min-w-0 truncate text-footnote text-warning-strong" data-testid="agent-tool-stuck-text">{text}</span>
      </Tooltip>
      {onStop && (
        <Button variant="default" size="compact" onClick={onStop} data-testid="agent-tool-stuck-stop">
          {formatMessage({ id: "agent.detail.stopTurn" })}
        </Button>
      )}
    </div>
  );
}
