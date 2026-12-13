import { useIntl } from "react-intl";
import { useAgentCurrentActivityState, useAgentDisplayState } from "../../store/agentStore";
import StatusDot from "../../components/ui/StatusDot";
import Tooltip from "../../components/ui/Tooltip";
import { formatAgentDisplayStateText } from "../../utils/activity";
import { useToolStuckText, visibleToolStuck } from "../../components/agent/AgentToolStuckNotice";
import { AgentComputerOfflineStatusLink } from "../../components/agent/AgentComputerOfflineStatusLink";
import { useAgentRuntimeSignInNeeded } from "../../components/agent/useAgentRuntimeSignInNeeded";
import { useAgentRuntimeRetired } from "../../components/agent/useAgentRuntimeRetired";
import { RuntimeSignInAction } from "../../components/machine/RuntimeSignInAction";
import { useMediaQuery } from "../../hooks/effectPrimitives";

/**
 * The status dot and its words as one item of the head's name row, which lines its texts up on one baseline
 * (cindyz, #proj-raft-ui:13b9cf50): the words give the group its baseline, and the dot, out of baseline
 * alignment, is centered on the words' line (raft-design alignment.md, a mark that leads text). Its floor is the
 * dot (`min-w-2.5`): on a squeezed head the words give way to nothing but the dot stays, and the name yields.
 */
const STATUS_GROUP = "flex min-w-2.5 max-w-fit flex-1 items-baseline gap-2";

// Isolated component — subscribes to a single agent's activity to avoid
// re-rendering the entire ChatPanel on any agent status change.
export function AgentDMStatus({ agentId }: { agentId: string }) {
  const intl = useIntl();
  const displayState = useAgentDisplayState(agentId);
  // task #25: stuck on one tool call reads as that, not as a plain "busy".
  const toolStuckText = useToolStuckText(visibleToolStuck(useAgentCurrentActivityState(agentId)?.toolStuck, displayState));
  const activityText = toolStuckText ?? formatAgentDisplayStateText(intl, displayState);
  // #triage:#494: a start waiting for the runtime's sign-in: the error light,
  // "Sign-in needed for <runtime>" ("Sign-in needed" on a phone) with the sentence on hover in place of the
  // daemon's, and Sign in for whoever can act on the agent's Computer.
  const signIn = useAgentRuntimeSignInNeeded(agentId, displayState);
  // A phone's header (below md) has room only for "Sign-in needed"; the
  // runtime is named in the sentence on hover/press (Cat, PR #15282).
  const wide = useMediaQuery("(min-width: 768px)", true);
  // A retired runtime: "Kimi CLI is no longer supported" ("Change runtime" on a phone) on the
  // error light, the sentence on hover; the DM's notice above the composer
  // repeats it with Change runtime (AgentRuntimeRetiredNotice).
  const retired = useAgentRuntimeRetired(agentId, displayState);
  const held = retired ?? (signIn && !toolStuckText ? signIn : null);
  if (held) {
    return (
      <>
        <span className={STATUS_GROUP}>
          <StatusDot presence="error" title={held.detail} className="shrink-0 self-center" />
          <Tooltip content={held.detail}>
            <span className="min-w-0 truncate font-mono text-mono-meta text-foreground-hint" data-testid={retired ? "agent-dm-status-runtime-retired" : "agent-dm-status-sign-in-needed"}>
              {wide ? held.fullText : held.shortText}
            </span>
          </Tooltip>
        </span>
        {/* The sentence for a screen reader and the keyboard (the tooltip is hover only). */}
        <span className="sr-only" data-testid={retired ? "agent-dm-status-runtime-retired-detail" : "agent-dm-status-sign-in-detail"}>{held.detail}</span>
        {!retired && signIn && <RuntimeSignInAction machineId={signIn.machineId} runtimeId={signIn.runtimeId} testId="agent-dm-status-sign-in" />}
      </>
    );
  }
  return (
    <>
      <span className={STATUS_GROUP}>
        <StatusDot activity={displayState.activity} runningWorkers={displayState.runningWorkers} external={displayState.isExternal && !displayState.isOnline} title={activityText} className="shrink-0 self-center" />
        {/* Computer offline (#triage:#206) or Computer update required: the words open that Computer. */}
        <Tooltip content={activityText}>
        {!toolStuckText && (displayState.blocked === "computer_offline" || displayState.blocked === "computer_too_old") ? (
          <AgentComputerOfflineStatusLink agentId={agentId} className="min-w-0 truncate font-mono text-mono-meta" testId={displayState.blocked === "computer_offline" ? "agent-dm-status-computer-offline" : "agent-dm-status-computer-too-old"}>
            {activityText}
          </AgentComputerOfflineStatusLink>
        ) : (
        <span
          className={`min-w-0 truncate font-mono text-mono-meta ${toolStuckText ? "text-warning-strong" : "text-foreground-hint"}`}
          data-testid={toolStuckText ? "agent-dm-status-tool-stuck" : undefined}
        >
          {activityText}
        </span>
        )}
        </Tooltip>
      </span>
    </>
  );
}
