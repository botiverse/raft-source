// The coarse agent state (AGENT_ACTIVITY_STATE_EVENT) for an agent this tab
// does not subscribe to (store/agentActivitySubscriptions.ts): status dots,
// the sidebar and the Working-now faces run on it. A subscribed agent's
// detailed push carries the same state, so its coarse one is left alone.
import type { AgentActivityStatePayload } from "@botiverse/raft-shared";
import { useAgentStore } from "./agentStore";
import { isAgentActivitySubscribed } from "./agentActivitySubscriptions";
import { useLiveAgentActivityStore } from "./liveAgentActivityStore";
import { useServerStore } from "./serverStore";

export type { DeliveryHoldCarrier } from "./events/activityTypedCarriers";

export function applyAgentActivityState(data: AgentActivityStatePayload): void {
  if (typeof data?.agentId !== "string" || typeof data.activity !== "string") return;
  if (isAgentActivitySubscribed(data.agentId)) return;
  // The delivery hold rides the coarse state too: whoever mentions the agent sees it can't respond.
  useAgentStore.getState().updateActivity(data.agentId, data.activity, {
    serverSeq: data.serverSeq, timestamp: data.timestamp,
    deliveryHold: data.deliveryHold, serviceTier: data.serviceTier, appliedReasoningEffort: data.appliedReasoningEffort, runningWorkers: data.runningWorkers,
  });
  const agents = useAgentStore.getState().agents;
  const currentServerId = useServerStore.getState().current?.id;
  const agent = agents.find((candidate) => candidate.id === data.agentId);
  if (currentServerId && agent && (!agent.serverId || agent.serverId === currentServerId)) {
    useLiveAgentActivityStore.getState().recordStatusActivity({ agentId: data.agentId, activity: data.activity, timestamp: data.timestamp, fromCoarseState: true }, agents);
  }
}
