import { useMemo } from "react";
import { useIntl } from "react-intl";
import { useAgentStore } from "../../../store/agentStore";
import ConfirmDialog from "../../ConfirmDialog";
import { ChannelMemberListShell, ChannelMemberRow } from "../../channel/ChannelMemberList";
import { mcpPickerAgents } from "./mcpAccountAgentRows";
import type { McpAppAccountAgent } from "./mcpAppApi";

/**
 * Make default / Remove default for one team account of an MCP App (#proj-apps:#121, Kirby's mock v2):
 * asks first and names the Agents that change account (`mcpDefaultFollowers`, the old Make default
 * impact preview now with who), as the channel member list's rows without their status lights (who
 * a change affects, not who is online). Make default is primary (it gives Agents an account); Remove
 * default is warning (they have none until another default or a pick in Edit), with Keep default
 * beside it and focus on it. A refusal stays in the dialog (ConfirmDialog).
 */
export function McpDefaultChangeDialog({
  mode,
  appName,
  account,
  currentDefault,
  followers,
  onConfirm,
  onClose,
}: {
  mode: "make" | "remove";
  appName: string;
  /** The account being made (or no longer) the default, as its row names it. */
  account: string;
  /** The default it replaces (make only), as its row names it; null when the App has none. */
  currentDefault: string | null;
  /** The Agents that follow the default now (`mcpDefaultFollowers`). */
  followers: readonly McpAppAccountAgent[];
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const storeAgents = useAgentStore((state) => state.agents);
  const agents = useMemo(() => mcpPickerAgents(followers, storeAgents), [followers, storeAgents]);
  const count = agents.length;
  const make = mode === "make";
  const lead = make
    ? formatMessage(
      { id: currentDefault !== null ? "settings.mcpApp.accounts.makeDefaultMoves" : "settings.mcpApp.accounts.makeDefaultStarts" },
      { count, from: currentDefault ?? "", account },
    )
    : formatMessage({ id: "settings.mcpApp.accounts.stopDefaultLeaves" }, { count, app: appName });
  return (
    <ConfirmDialog
      title={formatMessage({ id: make ? "settings.mcpApp.accounts.makeDefaultTitle" : "settings.mcpApp.accounts.stopDefaultTitle" }, { account })}
      message={(
        <div className="stack-y-3" data-testid="mcp-default-change">
          <p data-testid="mcp-default-change-lead">{lead}</p>
          {count > 0 ? (
            <ChannelMemberListShell framed className="max-h-56" data-testid="mcp-default-change-agents">
              <ul>
                {agents.map((agent) => (
                  <li key={agent.agentId} data-testid={`mcp-default-change-agent-${agent.agentId}`}>
                    <ChannelMemberRow type="agent" agentId={agent.agentId} agentAvatarUrl={agent.avatarUrl} name={agent.name} activity={false} />
                  </li>
                ))}
              </ul>
            </ChannelMemberListShell>
          ) : null}
          <p>{formatMessage({ id: make ? "settings.mcpApp.accounts.makeDefaultLater" : "settings.mcpApp.accounts.stopDefaultRecover" })}</p>
        </div>
      )}
      confirmLabel={formatMessage({ id: make ? "settings.mcpApp.accounts.makeDefault" : "settings.mcpApp.accounts.stopDefault" })}
      cancelLabel={make ? undefined : formatMessage({ id: "settings.mcpApp.accounts.keepDefault" })}
      confirmVariant={make ? "primary" : "warning"}
      initialFocus={make ? undefined : "cancel"}
      confirmTestId="mcp-default-change-confirm"
      onConfirm={onConfirm}
      onClose={onClose}
      maxWidthClass="max-w-md"
      layer={1}
    />
  );
}
