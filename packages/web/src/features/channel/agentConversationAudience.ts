import type { IntlShape } from "react-intl";
import type { AgentConversationSide } from "./AgentConversationHeading";

/** Who can see a side: the line under the head's name, and under each side in the avatar's menu (AgentConversationMenu). */
export function agentConversationAudience(formatMessage: IntlShape["formatMessage"], side: AgentConversationSide, agentName: string): string {
  return side === "lounge"
    ? formatMessage({ id: "agent.lounge.audienceNotice" })
    : formatMessage({ id: "agent.lounge.audience.private" }, { name: agentName });
}
