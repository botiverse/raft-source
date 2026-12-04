import { useMemo } from "react";
import { useIntl } from "react-intl";
import { isRuntimeRetired, retiredRuntimeNeedsComputerUpdate } from "@botiverse/raft-shared";
import type { RetiredRuntimeId } from "@botiverse/raft-shared";
import { useAgentStore } from "../../store/agentStore";
import { useMachineStore } from "../../store/machineStore";
import type { AgentDisplayState } from "../../store/agentStore";
import { formatRuntimeRetiredDetail, formatRuntimeRetiredText, runtimeRetiredLeadsWithComputerUpdate } from "../../utils/runtimeRetiredCopy";

/** What the status surfaces show while the server refuses the agent's starts because its runtime is retired. */
export interface AgentRuntimeRetired {
  runtimeId: RetiredRuntimeId;
  /** Its Computer is too old for the suggested replacement: the words and the action lead with updating it. */
  computerUpdateFirst: boolean;
  /** "Kimi CLI is no longer supported". */
  fullText: string;
  /** Where there is no room for the runtime: the action, "Change runtime" or "Computer update required". */
  shortText: string;
  /** Why it can't start, where to switch and what is kept. */
  detail: string;
}

/**
 * An agent the server says is on a retired runtime (`blockedReason:
 * runtime_retired`, read by `useAgentDisplayState` as `blocked`), with its
 * words. Null for every other state and for an agent the list doesn't hold.
 * `displayState` is the caller's `useAgentDisplayState` for the same agent.
 * Whoever may edit the agent gets Change runtime beside it
 * (`AgentRuntimeRetiredNotice`, the profile's status chip).
 */
export function useAgentRuntimeRetired(agentId: string, displayState: Pick<AgentDisplayState, "blocked">): AgentRuntimeRetired | null {
  const { formatMessage } = useIntl();
  const { blocked } = displayState;
  const runtime = useAgentStore((state) => state.agents.find((candidate) => candidate.id === agentId)?.runtime);
  // Its Computer too old for the suggested replacement: the pickers' "(update
  // computer)" rule on the runtimes it reports (`retiredRuntimeNeedsComputerUpdate`,
  // which the server's Start refusal uses too); an update's report flips it back.
  const machineId = useAgentStore((state) => state.agents.find((candidate) => candidate.id === agentId)?.machineId ?? null);
  const machineRuntimes = useMachineStore((state) => (machineId ? state.machines.find((machine) => machine.id === machineId)?.runtimes : undefined));
  const updateFirst = isRuntimeRetired(runtime) && retiredRuntimeNeedsComputerUpdate(runtime, machineRuntimes);
  return useMemo(() => {
    if (blocked !== "runtime_retired" || !isRuntimeRetired(runtime)) return null;
    const computerUpdateFirst = runtimeRetiredLeadsWithComputerUpdate(runtime, updateFirst);
    return {
      runtimeId: runtime,
      computerUpdateFirst,
      fullText: formatRuntimeRetiredText(formatMessage, runtime, "full"),
      shortText: formatRuntimeRetiredText(formatMessage, runtime, "short", computerUpdateFirst),
      detail: formatRuntimeRetiredDetail(formatMessage, runtime, computerUpdateFirst),
    };
  }, [blocked, formatMessage, runtime, updateFirst]);
}
