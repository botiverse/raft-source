// The agent Apps tab's list layout (AgentAppRow): its container and its rows' columns.

/** The Apps list's container: its rows take columns once it is wide enough (the agent panel, a full page). */
export const AGENT_APPS_CONTAINER_CLASS = "@container/agent-apps";
/**
 * The rows' group on a wide container owns the columns, App · account · actions (v33 D2 agent-penny), and each row takes
 * them as a subgrid, so the actions line up however wide each row's are. raft-ui's ListRow has no column layout yet, so
 * the grid is composed here, as the MCP App's account rows do (follow-up: a column layout upstream in raft-ui).
 */
export const AGENT_APP_ROWS_CLASS = "@lg/agent-apps:grid @lg/agent-apps:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_auto] @lg/agent-apps:gap-x-3";
