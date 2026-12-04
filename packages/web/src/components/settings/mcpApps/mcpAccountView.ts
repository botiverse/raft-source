/**
 * How the Accounts section (RFC 087 §7.3) reads one Connection: its kind, its owner and its label,
 * the layout its rows share, and the Agents an account's picker starts from. Pure, for
 * McpAccountRow, McpAccountEditAgentsDialog, McpAppConnectionsSection and McpAppMemberAccounts.
 */
import type { IntlShape } from "react-intl";
import { connectionDisplayName } from "./McpConnectionRow";
import type { McpPickerValue } from "./mcpAccountAgentRows";
import type { McpAccountKind, McpAgentAccountView, McpConnectionView } from "./mcpAppApi";

/**
 * The container the account rows answer to (RFC 087 §7.3, R35/R36): three columns from 32rem, one
 * account per line below. raft-ui's ListRow has no column layout yet, so the grid is composed here
 * (follow-up: a column layout upstream in raft-ui).
 */
export const MCP_ACCOUNTS_CONTAINER_CLASS = "@container/mcp-accounts";
/**
 * The rows' group on a wide container owns the columns, Account · Agents · actions, and the
 * heads and rows take them as a subgrid: the actions column is as wide as the widest row's, so a
 * grid per row gave each row (and the heads, with no actions) columns of its own.
 */
export const MCP_ACCOUNT_ROWS_CLASS = "@lg/mcp-accounts:grid @lg/mcp-accounts:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] @lg/mcp-accounts:gap-x-3";
/** One ListRow of the group: the heads, or an account. */
export const MCP_ACCOUNT_ROW_CLASS = "@lg/mcp-accounts:col-span-full @lg/mcp-accounts:grid @lg/mcp-accounts:grid-cols-subgrid";
/** The row's cells: the group's columns on a wide container; stacked, actions at the end of the first line, on a narrow one. */
export const MCP_ACCOUNT_GRID_CLASS = "grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 @lg/mcp-accounts:col-span-full @lg/mcp-accounts:grid-cols-subgrid @lg/mcp-accounts:items-center";

/** The connection's kind: an older server sends none, which is a shared one. */
export function mcpAccountKind(connection: Pick<McpConnectionView, "ownerKind">): McpAccountKind {
  return connection.ownerKind ?? "shared";
}

/**
 * A personal account's owner as a name: their display name, else "Former member" once they left the
 * server (or the server sent no owner), else "A member".
 */
export function mcpAccountOwnerName(connection: Pick<McpConnectionView, "owner">, formatMessage: IntlShape["formatMessage"]): string {
  const owner = connection.owner ?? null;
  const name = owner?.displayName?.trim();
  if (name) return name;
  return formatMessage({ id: !owner || owner.departed ? "settings.mcpApp.accounts.formerMember" : "settings.mcpApp.accounts.aMember" });
}

/** The account's provider label (an email, a workspace), else its name, else "Unnamed connection". */
export function mcpAccountLabel(connection: McpConnectionView, unnamed: string): string {
  return connection.accountLabel?.trim() || connectionDisplayName(connection, unnamed);
}

/**
 * Edit's picker value for an account: the Agents it is given (personal) or pinned to it (team), never
 * "All agents": the default is the row menu's Make default / Remove default (#proj-apps:#121), so
 * Edit only picks Agents, the default included.
 */
export function initialMcpAccountAgents(connection: McpConnectionView): McpPickerValue {
  return { allAgents: false, agentIds: (connection.agents ?? []).map((agent) => agent.agentId) };
}

/**
 * The account one of the viewer's own Agents uses now (App view `myAgents`, R15), as one line: whose
 * it is ("Team account", "Your account", "Bob's account") and its label (an email, a workspace),
 * else its name; "No account it can use" when the server refuses the Agent the App.
 */
export function mcpAgentAccountLine(
  account: McpAgentAccountView | null,
  viewerUserId: string | null,
  formatMessage: IntlShape["formatMessage"],
): string {
  if (!account) return formatMessage({ id: "settings.mcpApp.memberAccounts.noAccount" });
  const who = mcpAgentAccountWho(account, viewerUserId, formatMessage);
  const label = account.label?.trim() || account.name?.trim();
  return label ? formatMessage({ id: "settings.mcpApp.memberAccounts.accountLine" }, { who, account: label }) : who;
}

/** A personal account's owner (`McpAgentAccountView`): their name, "Former member" (null: deleted), else "A member" (absent: an older server). */
export function mcpAgentAccountOwnerName(account: Pick<McpAgentAccountView, "ownerDisplayName">, formatMessage: IntlShape["formatMessage"]): string {
  return account.ownerDisplayName?.trim()
    || formatMessage({ id: account.ownerDisplayName === null ? "settings.mcpApp.accounts.formerMember" : "settings.mcpApp.accounts.aMember" });
}

/** Whose account an Agent uses: "Team account", "Your account" or "Bob's account". */
export function mcpAgentAccountWho(account: McpAgentAccountView, viewerUserId: string | null, formatMessage: IntlShape["formatMessage"]): string {
  if (account.kind === "shared") return formatMessage({ id: "settings.mcpApp.accounts.sharedAccount" });
  if (viewerUserId !== null && account.ownerUserId === viewerUserId) return formatMessage({ id: "settings.mcpApp.accounts.yourAccount" });
  return formatMessage({ id: "settings.mcpApp.accounts.ownerAccount" }, { owner: mcpAgentAccountOwnerName(account, formatMessage) });
}
