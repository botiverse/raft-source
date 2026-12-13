import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { PanelHeaderContent, PanelMeta } from "@botiverse/raft-ui";
import { agentConversationAudience } from "./agentConversationAudience";

/** Which of an agent's two conversations is open: its Lounge, or your private DM with it. */
export type AgentConversationSide = "lounge" | "private";

/**
 * An agent DM's or its Lounge's name in the conversation head (Agent Lounge v0): the name row (`children`) and,
 * after it (under it on a phone), one line saying who can see this conversation. Going to the agent's other
 * conversation is the avatar before this heading, a menu button (AgentConversationMenu).
 *
 * The name row and the line under it give way when the head runs out of room (truncate; the status, then the name).
 */
export function AgentConversationHeading({ agentName, side, children }: {
  agentName: string;
  side: AgentConversationSide;
  children?: ReactNode;
}) {
  const { formatMessage } = useIntl();
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3" data-testid="agent-conversation-heading">
      {/* raft-ui's head rule: one line from md up (who can see it after the name, giving way first), stacked on a phone. */}
      <PanelHeaderContent className="min-w-14 flex-initial">
        {children ? <div className="flex min-w-0 items-baseline gap-2">{children}</div> : null}
        <PanelMeta render={<p />} className="truncate" data-testid="agent-conversation-audience">{agentConversationAudience(formatMessage, side, agentName)}</PanelMeta>
      </PanelHeaderContent>
    </div>
  );
}
