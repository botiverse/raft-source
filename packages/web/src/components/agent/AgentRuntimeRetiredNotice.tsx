import { Button, helperText } from "@botiverse/raft-ui";
import { useCallback } from "react";
import { useIntl } from "react-intl";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useAgentDisplayState, useAgentStore } from "../../store/agentStore";
import { useAuthStore } from "../../store/authStore";
import { useServerPermissions } from "../../hooks/useServerPermissions";
import { canViewAgentPrivateSurfaces } from "../../utils/agentVisibility";
import Banner from "../ui/Banner";
import { useAgentRuntimeRetired } from "./useAgentRuntimeRetired";
import { useOpenAgentComputer } from "./useOpenAgentComputer";

/**
 * Whoever may edit the agent (its settings' runtime editor is theirs): the one
 * rule for offering Change runtime beside a retired runtime's words. Kept here,
 * not beside useAgentRuntimeRetired: the member list's parts read that hook in
 * node-environment tests and must not load the auth store (localStorage).
 */
function useCanChangeAgentRuntime(agentId: string): boolean {
  const agent = useAgentStore((state) => state.agents.find((candidate) => candidate.id === agentId));
  const currentUserId = useAuthStore((state) => state.user?.id);
  const { capabilities } = useServerPermissions();
  return Boolean(agent && !agent.deletedAt && canViewAgentPrivateSurfaces(agent, currentUserId, capabilities.editAgents));
}

/**
 * The retired runtime's sentence as a notice (above a DM's composer, in the
 * agent's profile): why it can't start, where to switch and what is kept, with
 * Change runtime for whoever may edit the agent: it opens the agent's settings
 * at the runtime (`onChangeRuntime` where they are on screen, the agent's page
 * with its runtime editor open otherwise). When its Computer is too old for the
 * suggested replacement, the words lead with updating it and the action opens
 * that Computer's page, where its update is. Nothing for any other agent.
 */
export function AgentRuntimeRetiredNotice({ agentId, onChangeRuntime }: { agentId: string; onChangeRuntime?: () => void }) {
  const { formatMessage } = useIntl();
  const retired = useAgentRuntimeRetired(agentId, useAgentDisplayState(agentId));
  const canChange = useCanChangeAgentRuntime(agentId);
  const nav = useAppNavigate();
  const openAgentRuntimeSettings = useCallback(() => nav.toAgentRuntimeSettings(agentId), [agentId, nav]);
  const { open: openComputer } = useOpenAgentComputer(agentId);
  if (!retired) return null;
  const updateComputer = retired.computerUpdateFirst ? openComputer : null;
  return (
    <Banner
      intent="warning"
      density="sm"
      live={false}
      data-testid="agent-runtime-retired-notice"
      actions={canChange ? (updateComputer ? (
        <Button size="md" onClick={updateComputer} data-testid="agent-runtime-retired-open-computer">
          {formatMessage({ id: "agent.status.openComputer" })}
        </Button>
      ) : (
        <Button size="md" onClick={onChangeRuntime ?? openAgentRuntimeSettings} data-testid="agent-runtime-retired-change-runtime">
          {formatMessage({ id: "agent.status.runtimeRetired.changeRuntime" })}
        </Button>
      )) : undefined}
    >
      {helperText(retired.detail, { why: "recovery", about: "agent runtime" })}
    </Banner>
  );
}
