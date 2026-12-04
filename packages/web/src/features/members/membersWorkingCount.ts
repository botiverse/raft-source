import { isExternalAgentRuntime } from "@botiverse/raft-shared";
import { isAgentInMemberLists, resolveAgentDisplayState } from "../../store/agentStore";
import type { useAgentStore } from "../../store/agentStore";
import { activityPresence } from "../../utils/activity";

/** How many of the listed agents are busy (working, thinking, or through their Workers: Kirby): a number, so a store update that leaves it alone renders nothing. */
export function selectWorkingAgentCount(state: ReturnType<typeof useAgentStore.getState>): number {
  let working = 0;
  for (const agent of state.agents) {
    if (!isAgentInMemberLists(agent)) continue;
    const external = agent.external === true || isExternalAgentRuntime(agent.runtime);
    const { activity, runningWorkers } = resolveAgentDisplayState(agent, state.agentActivities[agent.id], external);
    if (activityPresence(activity, runningWorkers) === "busy") working += 1;
  }
  return working;
}
