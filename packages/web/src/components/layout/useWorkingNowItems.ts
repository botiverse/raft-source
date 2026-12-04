import { useCallback, useMemo } from "react";
import { isExternalAgentRuntime } from "@botiverse/raft-shared";
import { resolveAgentDisplayState, useAgentStore } from "../../store/agentStore";
import { useServerStore } from "../../store/serverStore";
import { getRunningWorkersText, isBusyThroughWorkers, runningWorkersTextDescriptor } from "../../utils/activity";
import { agentFallbackLabel } from "../../utils/liveAgentActivity";
import type { LiveAgentActivityItem } from "../../utils/liveAgentActivity";

interface WorkerBusyAgent {
  agentId: string;
  agentName: string;
  agentAvatarUrl: string | null;
  runningWorkers: number;
  presenceOnly: boolean;
}

/**
 * The agents busy only through their Workers (their light is yellow:
 * `isBusyThroughWorkers` on the display state), as JSON: a string, so an
 * agent-store update that changes none of them renders nothing.
 *
 * Only the current server's agents, by the rule the live rows follow
 * (store/agentActivityStateEvent.ts): no current server, none; an agent
 * without a serverId is this server's. Another server's agent met in a joint
 * channel is in `agents` too (ensureAgentProfile) and never listed here.
 */
export function selectWorkerBusyAgentsKey(state: ReturnType<typeof useAgentStore.getState>, currentServerId: string | undefined): string {
  if (!currentServerId) return "";
  const busy: WorkerBusyAgent[] = [];
  for (const agent of state.agents) {
    if (agent.deletedAt) continue;
    if (agent.serverId && agent.serverId !== currentServerId) continue;
    const external = agent.external === true || isExternalAgentRuntime(agent.runtime);
    const display = resolveAgentDisplayState(agent, state.agentActivities[agent.id], external);
    if (!isBusyThroughWorkers(display)) continue;
    busy.push({
      agentId: agent.id,
      agentName: agent.displayName || agent.name || agentFallbackLabel(),
      agentAvatarUrl: agent.avatarUrl ?? null,
      runningWorkers: display.runningWorkers ?? 0,
      presenceOnly: display.runningWorkersPresenceOnly === true,
    });
  }
  return busy.length === 0 ? "" : JSON.stringify(busy);
}

function workerBusyItem(agent: WorkerBusyAgent): LiveAgentActivityItem {
  return {
    id: `workers:${agent.agentId}`,
    kind: "activity",
    agentId: agent.agentId,
    agentName: agent.agentName,
    agentAvatarUrl: agent.agentAvatarUrl,
    text: getRunningWorkersText(agent.runningWorkers, agent.presenceOnly),
    textDescriptor: runningWorkersTextDescriptor(agent.runningWorkers, agent.presenceOnly),
    context: null,
    activity: "online",
    createdAt: 0,
    startedAt: 0,
    idleSince: null,
  };
}

/**
 * Everyone at work for the workspace summary and its "Working now" list:
 * the live-activity rows, then each agent busy only through its Workers
 * ("Working through 2 Workers", Kirby) that has no row of its own. Only
 * these two: a channel's "working here" line reads the live rows alone (a
 * Worker's channel is not known), so the Worker rows never join the store.
 */
export function useWorkingNowItems(liveItems: readonly LiveAgentActivityItem[]): readonly LiveAgentActivityItem[] {
  const currentServerId = useServerStore((state) => state.current?.id);
  const selectKey = useCallback(
    (state: ReturnType<typeof useAgentStore.getState>) => selectWorkerBusyAgentsKey(state, currentServerId),
    [currentServerId],
  );
  const key = useAgentStore(selectKey);
  return useMemo(() => {
    if (!key) return liveItems;
    const listed = new Set(liveItems.map((item) => item.agentId));
    const extra = (JSON.parse(key) as WorkerBusyAgent[]).filter((agent) => !listed.has(agent.agentId)).map(workerBusyItem);
    return extra.length === 0 ? liveItems : [...liveItems, ...extra];
  }, [key, liveItems]);
}
