import { useIntl } from "react-intl";
import type { DeliveryHoldActivityDiagnostic } from "@botiverse/raft-shared";
import { useAgentCurrentActivityState, useAgentStore } from "../../store/agentStore";
import type { AgentDisplayState } from "../../store/agentStore";
import { deliveryHoldOf, formatDeliveryHoldText } from "../../utils/activity";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";

/** What the status surfaces show while the daemon holds the agent's deliveries. */
export interface AgentDeliveryHoldView {
  hold: DeliveryHoldActivityDiagnostic;
  /** "Can't respond: Claude usage limit reached, until 14:05". */
  text: string;
}

/**
 * `deliveryHoldOf` for one agent, with its words, for every status surface
 * (the status badge, the activity dot on avatars and in the @mention list):
 * someone about to mention the agent sees at once that it can't respond, and
 * why. Null while it is not held, offline, blocked (its Computer's own
 * state), only guessed online, or external.
 *
 * `displayState` is the caller's `useAgentDisplayState` for the same agent.
 */
export function useAgentDeliveryHold(agentId: string, displayState: AgentDisplayState): AgentDeliveryHoldView | null {
  const { formatMessage } = useIntl();
  const { options: timeOptions } = useTimeFormatter();
  const activityState = useAgentCurrentActivityState(agentId);
  const runtime = useAgentStore((state) => state.agents.find((candidate) => candidate.id === agentId)?.runtime ?? "");
  const model = useAgentStore((state) => state.agents.find((candidate) => candidate.id === agentId)?.model ?? null);
  if (displayState.blocked || displayState.likelyOnline || displayState.isExternal) return null;
  const hold = deliveryHoldOf({ activity: displayState.activity, deliveryHold: activityState?.deliveryHold });
  return hold ? { hold, text: formatDeliveryHoldText(formatMessage, hold, { runtime, model }, timeOptions) } : null;
}
