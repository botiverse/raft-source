import { useIntl } from "react-intl";
import type { McpAppView } from "./mcpAppApi";

/**
 * What waits on someone among the agents that have an MCP App, under its "Who can use it" (which
 * agents have it is the summary and Choose agents there, #wg-apps-ux:#21): agents pinned to a
 * Connection that was deleted or can't be used ("no connection selected", chosen on that Agent),
 * and agents waiting for someone to connect the App. Nothing while neither.
 */
export function McpAppAgentsAttention({ view }: { view: McpAppView }) {
  const { formatMessage } = useIntl();
  const summary = view.agentsSummary;
  const noConnection = summary.noConnection ?? 0;
  if (noConnection === 0 && summary.actionNeeded === 0) return null;
  return (
    <div className="stack-y-1" data-testid="mcp-app-agents-attention">
      {noConnection > 0 ? (
        <div className="text-caption font-bold text-warning-strong" data-testid="mcp-agents-no-connection">
          {formatMessage({ id: "settings.mcpApp.agents.noConnection" }, { count: noConnection })}
        </div>
      ) : null}
      {summary.actionNeeded > 0 ? (
        <div className="text-caption font-bold text-warning-strong" data-testid="mcp-agents-action-needed">
          {formatMessage({ id: "settings.mcpApp.agents.actionNeeded" }, { count: summary.actionNeeded })}
        </div>
      ) : null}
    </div>
  );
}
