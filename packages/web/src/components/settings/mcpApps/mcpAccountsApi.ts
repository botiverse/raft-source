/**
 * MCP App accounts (RFC 087): the `/api/mcp` calls behind the Accounts section, Settings ›
 * App authorizations (its connected accounts) and the Connect card (server: routes/managedMcp.ts,
 * services/managedMcpAccountsService.ts). Thin wrappers over the shared API client: a failure is
 * the client's error as is, for the caller to explain with `mcpAppErrorMessage`.
 *
 * Every write here is the person's own session (no assistant, no card dispatch); the server refuses
 * the account writes while the Server flag `mcp_personal_accounts` is off.
 */
import api from "../../../api/client";
import type { McpAccountsView, McpAppAccountAgentsView, McpConnectionAgentsResult, McpConnectionView } from "./mcpAppApi";

/** `GET /mcp/accounts`: the viewer's own accounts, plus the shared and members' accounts for admins. */
export async function fetchMcpAccounts(): Promise<McpAccountsView> {
  const { data } = await api.get<McpAccountsView>("/mcp/accounts");
  return data;
}

/** `GET /mcp/apps/:appId/account-agents`: every Agent the viewer can find, for an account's agent picker. */
export async function fetchMcpAccountAgents(appId: string): Promise<McpAppAccountAgentsView> {
  const { data } = await api.get<McpAppAccountAgentsView>(`/mcp/apps/${appId}/account-agents`);
  return data;
}

/**
 * "Members can connect their own account" for one App (admins). The server answers the App view; the caller reads the
 * App again (`useMcpAppView`, which filters its suggestion), so the answer is not kept here.
 */
export async function setMcpMembersCanConnect(appId: string, enabled: boolean): Promise<void> {
  await api.put<unknown>(`/mcp/apps/${appId}/members-can-connect`, { enabled });
}

/**
 * Gives a Connection to exactly these Agents (replace). Personal: the owner's grants (`allAgents`
 * refused). Shared (admins): `allAgents: true` makes it the App's default (`agentIds` empty then),
 * `false` gives the default up, omitted leaves it; `agentIds` are the Agents pinned to it.
 */
export async function setMcpConnectionAgents(
  connectionId: string,
  input: { allAgents?: boolean; agentIds: string[] },
): Promise<McpConnectionAgentsResult> {
  const { data } = await api.put<McpConnectionAgentsResult>(`/mcp/connections/${connectionId}/agents`, input);
  return data;
}

/** Gives a Connection to one more Agent, taking nobody away (the Connect card's choice). */
export async function addMcpConnectionAgent(connectionId: string, agentId: string): Promise<McpConnectionAgentsResult> {
  const { data } = await api.put<McpConnectionAgentsResult>(`/mcp/connections/${connectionId}/agents/${agentId}`);
  return data;
}

/**
 * Takes one Agent off a Connection, leaving every other Agent and `allAgents` as they are; nothing
 * when it isn't on it. Personal: its owner, even once its sign-in ran out. Shared (admins): unpins
 * the Agent back to the default, its on/off untouched.
 */
export async function removeMcpConnectionAgent(connectionId: string, agentId: string): Promise<McpConnectionAgentsResult> {
  const { data } = await api.delete<McpConnectionAgentsResult>(`/mcp/connections/${connectionId}/agents/${agentId}`);
  return data;
}

/** Deletes a Connection: its owner, or an admin (revoking a member's own account tells them). */
export async function deleteMcpConnection(connectionId: string): Promise<void> {
  await api.delete(`/mcp/connections/${connectionId}`);
}

/** Signs a Connection out: tokens deleted, the Connection kept (owner, or an admin for a member's own). */
export async function signOutMcpConnection(appId: string, connectionId: string): Promise<void> {
  await api.delete(`/mcp/apps/${appId}/connections/${connectionId}/oauth`);
}

/** Renames a Connection (admins for a shared one, the owner for a personal one). */
export async function renameMcpConnection(appId: string, connectionId: string, name: string): Promise<McpConnectionView> {
  const { data } = await api.patch<McpConnectionView>(`/mcp/apps/${appId}/connections/${connectionId}`, { name });
  return data;
}

/**
 * Turns the App on for these Agents (`enabled: true`, their binding left as is). Pinning an Agent to
 * a shared account never grants the App by itself, so a save that names an Agent without it calls
 * this too. One request per Agent, in order; stops at the first failure.
 */
export async function ensureMcpAppEnabled(appId: string, agentIds: readonly string[]): Promise<void> {
  for (const agentId of agentIds) {
    await api.put(`/mcp/agents/${agentId}/assignments/${appId}`, { enabled: true });
  }
}

/**
 * Turns the App on for one Agent and has it follow the App's default ("All agents") account
 * (`connectionId: null` clears a pin elsewhere), as today's Connect card Grant does for the default.
 */
export async function followMcpDefaultAccount(appId: string, agentId: string): Promise<void> {
  await api.put(`/mcp/agents/${agentId}/assignments/${appId}`, { enabled: true, connectionId: null });
}
