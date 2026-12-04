import {
  formatManagedMcpPromptName,
  formatManagedMcpWhoCanConnect,
  type AgentApiIntegrationMcpApp,
} from "@botiverse/raft-shared";
import { listAgentManagedMcpInventoryRows } from "./managedMcpService";

/**
 * This Server's MCP Apps as `raft integration list` shows them to an Agent, next to its Agent Login
 * services (MCP Apps and Agent Login Apps are all Raft Apps, of different types).
 *
 * Every enabled App is listed, with `grant` (does this Agent have it), `state` (its Connection
 * state for this Agent), `account` (active account kind — shared, or personal with the member's
 * handle, never email/label — RFC 087 §8), and `membersCanConnect` (whether a member can connect
 * their own account right now), so an Agent that lacks an App or needs a connection knows who to
 * ask with `raft integration login`. A disabled App is listed only when the Agent has it, so the
 * Agent can say why its tools are missing.
 *
 * All fields come from `listAgentManagedMcpInventoryRows` (`admitFromRows`) — the same answer the
 * runtime snapshot and the call path give. `toolNames` are the tools this Agent may call (or would
 * get once granted).
 */
export async function listAgentMcpAppsForIntegrationInventory(
  serverId: string,
  agentId: string,
): Promise<AgentApiIntegrationMcpApp[]> {
  const rows = await listAgentManagedMcpInventoryRows(serverId, agentId);
  return rows.flatMap(({ server: app, assignment, decision, status, account, membersCanConnect }) => {
    const grant = decision.grant === "revoked" || decision.grant === "not_granted" ? decision.grant : "granted";
    if (!app.enabled && grant !== "granted") return [];
    const allowed = assignment?.allowedTools ?? null;
    const toolNames = app.toolCatalog
      .map((tool) => tool.name)
      .filter((name) => allowed === null || allowed.includes(name));
    return [{
      type: "mcp" as const,
      id: app.id,
      name: app.name,
      description: app.description,
      homepageUrl: app.homepageUrl ?? null,
      state: status,
      access: "mcp_tools" as const,
      toolCount: toolNames.length,
      toolNames,
      grant,
      account,
      membersCanConnect,
    }];
  });
}

/**
 * The MCP App a `raft integration login` / `invoke` service argument names, if any: by id, or by
 * name (case-insensitive). Only the Apps this Agent has (the list above).
 */
export function findMcpAppForService(
  apps: readonly AgentApiIntegrationMcpApp[],
  rawService: string,
): AgentApiIntegrationMcpApp | null {
  const service = rawService.trim();
  if (!service) return null;
  const normalized = service.toLowerCase();
  return apps.find((app) => app.id === service) ?? apps.find((app) => app.name.toLowerCase() === normalized) ?? null;
}

/** Whether `raft integration login` has anything to ask a person for: a grant, or a Connection. */
export function mcpAppNeedsRequest(app: Pick<AgentApiIntegrationMcpApp, "state" | "grant">): boolean {
  return app.state !== "disabled" && (app.grant !== "granted" || app.state !== "ready");
}

/**
 * What `login` answers for an MCP App when it posts no card. Older CLIs print it as is (they do not
 * know MCP Apps), so it carries the whole next step.
 */
export function mcpAppLoginMessage(
  app: Pick<AgentApiIntegrationMcpApp, "id" | "name" | "state" | "grant" | "membersCanConnect">,
  outcome: "ready" | "disabled" | "target_required",
): string {
  // The name is quoted on one line, like every App name in model-facing text.
  const what = `${formatManagedMcpPromptName(app.name)} is an MCP App: it is used through the MCP tools it gives your runtime, not through Raft Agent Login.`;
  if (outcome === "ready") return `${what} It is already usable: call its MCP tools (if they are not in your tool list yet, use raft_app_tools / raft_app_call). No request was posted.`;
  if (outcome === "disabled") return `${what} It is switched off on this Server; a Server owner/admin can switch it on. No request was posted.`;
  const missing = app.grant !== "granted" ? "access to it" : "a connection to it";
  const who = app.grant !== "granted"
    ? ""
    : ` (${formatManagedMcpWhoCanConnect(app.membersCanConnect === true, "connect")})`;
  return `${what} You need ${missing}${who}. Rerun with --target <channel-or-thread> to post a request card there for a person who can grant or connect it: raft integration login --service ${JSON.stringify(app.id)} --target <channel-or-thread>. No request was posted.`;
}
